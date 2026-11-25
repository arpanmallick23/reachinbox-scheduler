import { Client } from '@elastic/elasticsearch';
import { prisma, EmailStatus, IndexingStatus } from '../db/prisma.js';

const ELASTICSEARCH_NODE = process.env.ELASTICSEARCH_NODE || 'http://localhost:9200';
const INDEX_NAME = 'reachinbox_email_schedules';
const MAX_INDEXING_ATTEMPTS = 5;

export interface EmailIndexDocument {
  id: string;
  userId: string;
  senderId: string;
  senderEmail: string;
  recipientEmails: string[];
  subject: string;
  body: string;
  status: EmailStatus;
  scheduledAt: string;
  sentAt?: string | null;
  failedAt?: string | null;
  failureReason?: string | null;
  previewUrl?: string | null;
  updatedAt: string;
}

export class ElasticsearchService {
  private client: Client;
  private isConnected = false;
  private recoveryTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.client = new Client({
      node: ELASTICSEARCH_NODE,
      maxRetries: 3,
      requestTimeout: 4000,
    });
  }

  startRecoveryWorker(intervalMs = 5000): void {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setInterval(async () => {
      try {
        await this.processPendingIndexingEvents();
      } catch (err) {
        // Suppress background poll errors
      }
    }, intervalMs);
    console.log('Elasticsearch durable recovery worker started');
  }

  stopRecoveryWorker(): void {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  async initIndex(): Promise<void> {
    try {
      const exists = await this.client.indices.exists({ index: INDEX_NAME });
      if (!exists) {
        await this.client.indices.create({
          index: INDEX_NAME,
          mappings: {
            properties: {
              id: { type: 'keyword' },
              userId: { type: 'keyword' },
              senderId: { type: 'keyword' },
              senderEmail: { type: 'keyword' },
              recipientEmails: { type: 'keyword' },
              subject: { type: 'text', analyzer: 'standard' },
              body: { type: 'text', analyzer: 'standard' },
              status: { type: 'keyword' },
              scheduledAt: { type: 'date' },
              sentAt: { type: 'date' },
              failedAt: { type: 'date' },
              failureReason: { type: 'text' },
              previewUrl: { type: 'keyword' },
              updatedAt: { type: 'date' },
            },
          },
        });
        console.log(`Created Elasticsearch index: ${INDEX_NAME}`);
      }
      this.isConnected = true;
    } catch (err) {
      console.warn('Elasticsearch index initialization skipped (ES offline or unreachable). Fallback to PostgreSQL active.');
      this.isConnected = false;
    }
  }

  // Write to PostgreSQL first, then try indexing in Elasticsearch
  async stageAndIndex(doc: EmailIndexDocument): Promise<void> {
    await prisma.indexingEvent.upsert({
      where: { scheduleId: doc.id },
      update: {
        payload: doc as any,
        status: IndexingStatus.PENDING,
        nextRetryAt: new Date(),
      },
      create: {
        scheduleId: doc.id,
        payload: doc as any,
        status: IndexingStatus.PENDING,
        nextRetryAt: new Date(),
      },
    });

    this.indexEmailSchedule(doc)
      .then(async (success) => {
        if (success) {
          await prisma.indexingEvent.updateMany({
            where: { scheduleId: doc.id },
            data: {
              status: IndexingStatus.COMPLETED,
              completedAt: new Date(),
            },
          });
        }
      })
      .catch(() => {
        // Event stays PENDING in DB; recovery worker retries it
      });
  }

  // Other workers skip rows already claimed by this batch
  async processPendingIndexingEvents(batchSize = 25): Promise<number> {
    const pendingEvents = await prisma.$transaction(
      async (tx) => {
        return tx.$queryRaw<
          Array<{
            id: string;
            scheduleId: string;
            payload: any;
            attempts: number;
          }>
        >`
          SELECT id, "scheduleId", payload, attempts
          FROM "IndexingEvent"
          WHERE status = 'PENDING'
            AND "nextRetryAt" <= NOW()
            AND attempts < ${MAX_INDEXING_ATTEMPTS}
          ORDER BY "createdAt" ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED;
        `;
      },
      { maxWait: 4000, timeout: 6000 }
    );

    if (pendingEvents.length === 0) return 0;

    let processedCount = 0;
    for (const event of pendingEvents) {
      const doc = event.payload as unknown as EmailIndexDocument;
      const success = await this.indexEmailSchedule(doc);
      if (success) {
        await prisma.$executeRaw`
          UPDATE "IndexingEvent"
          SET "status" = 'COMPLETED'::"IndexingStatus",
              "completedAt" = NOW()
          WHERE "id" = ${event.id};
        `;
        processedCount++;
      } else {
        const nextAttempts = event.attempts + 1;
        const backoffMs = Math.min(Math.pow(2, nextAttempts) * 1000, 60000);
        const isTerminal = nextAttempts >= MAX_INDEXING_ATTEMPTS;

        await prisma.$executeRaw`
          UPDATE "IndexingEvent"
          SET "attempts" = ${nextAttempts},
              "status" = CASE WHEN ${isTerminal} THEN 'FAILED'::"IndexingStatus" ELSE 'PENDING'::"IndexingStatus" END,
              "nextRetryAt" = NOW() + (${backoffMs} || ' milliseconds')::interval,
              "lastError" = 'Elasticsearch indexing unconfirmed or cluster unreachable'
          WHERE "id" = ${event.id};
        `;
      }
    }

    return processedCount;
  }

  async resetFailedIndexingEvent(scheduleId: string): Promise<boolean> {
    const updated = await prisma.$executeRaw`
      UPDATE "IndexingEvent"
      SET "status" = 'PENDING'::"IndexingStatus",
          "attempts" = 0,
          "nextRetryAt" = NOW(),
          "lastError" = NULL
      WHERE "scheduleId" = ${scheduleId}
        AND "status" = 'FAILED'::"IndexingStatus";
    `;
    return updated > 0;
  }

  async indexEmailSchedule(doc: EmailIndexDocument): Promise<boolean> {
    try {
      await this.client.index({
        index: INDEX_NAME,
        id: doc.id,
        document: doc,
        refresh: 'wait_for',
      });
      return true;
    } catch (err) {
      return false;
    }
  }

  async searchEmails(
    userId: string,
    query?: string,
    status?: EmailStatus,
    recipientEmail?: string,
    page = 1,
    limit = 20
  ) {
    const from = (page - 1) * limit;

    try {
      const mustClauses: any[] = [{ term: { userId } }];

      if (status) {
        mustClauses.push({ term: { status } });
      }

      if (recipientEmail) {
        mustClauses.push({ term: { recipientEmails: recipientEmail.toLowerCase() } });
      }

      if (query) {
        mustClauses.push({
          multi_match: {
            query,
            fields: ['subject^2', 'body', 'recipientEmails', 'senderEmail'],
            fuzziness: 'AUTO',
          },
        });
      }

      const result = await this.client.search({
        index: INDEX_NAME,
        from,
        size: limit,
        query: {
          bool: { must: mustClauses },
        },
        sort: [{ scheduledAt: { order: 'desc' } }],
      });

      const total =
        typeof result.hits.total === 'number' ? result.hits.total : result.hits.total?.value || 0;
      const hits = result.hits.hits.map((h: any) => h._source);

      return {
        source: 'elasticsearch',
        total,
        page,
        limit,
        data: hits,
      };
    } catch (err) {
      // Graceful fallback to PostgreSQL when Elasticsearch is degraded or offline
      return this.fallbackPostgresSearch(userId, query, status, recipientEmail, page, limit);
    }
  }

  // Synchronizes PostgreSQL state to Elasticsearch for recovery
  async syncPostgresToElasticsearch(userId?: string): Promise<number> {
    const schedules = await prisma.emailSchedule.findMany({
      where: userId ? { userId } : undefined,
      include: {
        recipients: true,
        sender: true,
        deliveryAttempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      take: 500,
    });

    let indexedCount = 0;
    for (const s of schedules) {
      const doc: EmailIndexDocument = {
        id: s.id,
        userId: s.userId,
        senderId: s.senderId,
        senderEmail: s.sender.email,
        recipientEmails: s.recipients.map((r) => r.email),
        subject: s.subject,
        body: s.body,
        status: s.status,
        scheduledAt: s.scheduledAt.toISOString(),
        sentAt: s.sentAt?.toISOString() || null,
        failedAt: s.failedAt?.toISOString() || null,
        failureReason: s.failureReason,
        previewUrl: s.deliveryAttempts[0]?.previewUrl || null,
        updatedAt: s.updatedAt.toISOString(),
      };

      const success = await this.indexEmailSchedule(doc);
      if (success) indexedCount++;
    }

    return indexedCount;
  }

  private async fallbackPostgresSearch(
    userId: string,
    query?: string,
    status?: EmailStatus,
    recipientEmail?: string,
    page = 1,
    limit = 20
  ) {
    const skip = (page - 1) * limit;

    const where: any = { userId };
    if (status) where.status = status;
    if (recipientEmail) {
      where.recipients = { some: { email: { contains: recipientEmail, mode: 'insensitive' } } };
    }
    if (query) {
      where.OR = [
        { subject: { contains: query, mode: 'insensitive' } },
        { body: { contains: query, mode: 'insensitive' } },
      ];
    }

    const [total, items] = await Promise.all([
      prisma.emailSchedule.count({ where }),
      prisma.emailSchedule.findMany({
        where,
        skip,
        take: limit,
        orderBy: { scheduledAt: 'desc' },
        include: {
          recipients: true,
          sender: true,
          deliveryAttempts: { take: 1, orderBy: { createdAt: 'desc' } },
        },
      }),
    ]);

    return {
      source: 'postgresql_fallback',
      total,
      page,
      limit,
      data: items.map((item) => ({
        id: item.id,
        userId: item.userId,
        senderId: item.senderId,
        senderEmail: item.sender.email,
        recipientEmails: item.recipients.map((r) => r.email),
        subject: item.subject,
        body: item.body,
        status: item.status,
        scheduledAt: item.scheduledAt.toISOString(),
        sentAt: item.sentAt?.toISOString() || null,
        failedAt: item.failedAt?.toISOString() || null,
        failureReason: item.failureReason,
        previewUrl: item.deliveryAttempts[0]?.previewUrl || null,
        updatedAt: item.updatedAt.toISOString(),
      })),
    };
  }
}

export const elasticsearchService = new ElasticsearchService();
