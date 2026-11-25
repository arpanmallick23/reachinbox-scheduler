import { prisma } from '../db/prisma.js';
import { EmailStatus, OutboxStatus, Prisma } from '@prisma/client';
import { assertValidTransition } from './email-status.service.js';

export interface CreateScheduleInput {
  userId: string;
  senderId: string;
  recipientEmails: string[];
  subject: string;
  body: string;
  scheduledAt: Date;
}

export interface OutboxEventRecord {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: any;
  attempts: number;
}

const MAX_OUTBOX_RETRIES = 5;

// Save schedule and outbox event in the same transaction
export async function createEmailScheduleWithOutbox(
  input: CreateScheduleInput
): Promise<{ scheduleId: string; outboxEventId: string }> {
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const sender = await tx.emailSender.findFirst({
      where: {
        id: input.senderId,
        userId: input.userId,
      },
    });

    if (!sender) {
      throw new Error(`Invalid sender: sender does not belong to the user`);
    }

    const schedule = await tx.emailSchedule.create({
      data: {
        userId: input.userId,
        senderId: input.senderId,
        subject: input.subject,
        body: input.body,
        scheduledAt: input.scheduledAt,
        status: EmailStatus.SCHEDULED,
        recipients: {
          create: input.recipientEmails.map((email) => ({ email })),
        },
      },
    });

    const outboxEvent = await tx.outboxEvent.create({
      data: {
        aggregateId: schedule.id,
        eventType: 'EMAIL_SCHEDULED',
        status: OutboxStatus.PENDING,
        payload: {
          scheduleId: schedule.id,
          userId: input.userId,
          senderId: input.senderId,
          senderEmail: sender.email,
          recipients: input.recipientEmails,
          subject: input.subject,
          body: input.body,
          scheduledAt: input.scheduledAt.toISOString(),
        },
      },
    });

    return { scheduleId: schedule.id, outboxEventId: outboxEvent.id };
  });
}

// Other workers skip rows already claimed by this batch
export async function processOutboxBatch(
  publisher: (events: OutboxEventRecord[]) => Promise<void>,
  batchSize = 50
): Promise<number> {
  let claimedEvents: OutboxEventRecord[] = [];

  try {
    return await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const events = await tx.$queryRaw<OutboxEventRecord[]>`
          SELECT id, "aggregateId", "eventType", payload, attempts
          FROM "OutboxEvent"
          WHERE status = 'PENDING'
             OR (status = 'FAILED' AND attempts < ${MAX_OUTBOX_RETRIES})
          ORDER BY "createdAt" ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED;
        `;

        if (events.length === 0) {
          return 0;
        }

        claimedEvents = events;

        await publisher(events);

        const eventIds = events.map((e) => e.id);
        await tx.outboxEvent.updateMany({
          where: { id: { in: eventIds } },
          data: {
            status: OutboxStatus.PUBLISHED,
            publishedAt: new Date(),
          },
        });

        return events.length;
      },
      {
        maxWait: 5000,
        timeout: 10000,
      }
    );
  } catch (err: any) {
    if (claimedEvents.length > 0) {
      for (const event of claimedEvents) {
        const nextAttempts = event.attempts + 1;
        await prisma.outboxEvent.update({
          where: { id: event.id },
          data: {
            attempts: nextAttempts,
            status: nextAttempts >= MAX_OUTBOX_RETRIES ? OutboxStatus.FAILED : OutboxStatus.PENDING,
            lastError: err?.message || 'Publish error',
          },
        }).catch((e) => console.error('Failed to record outbox failure attempt:', e));
      }
    }
    throw err;
  }
}

// Atomic claim: worker claims SCHEDULED -> PROCESSING
export async function claimEmailScheduleForProcessing(
  id: string,
  expectedVersion?: number
): Promise<boolean> {
  const versionCondition =
    expectedVersion !== undefined
      ? Prisma.sql`AND "version" = ${expectedVersion}`
      : Prisma.empty;

  const result = await prisma.$executeRaw`
    UPDATE "EmailSchedule"
    SET "status" = 'PROCESSING',
        "processingStartedAt" = NOW(),
        "version" = "version" + 1,
        "updatedAt" = NOW()
    WHERE "id" = ${id}
      AND "status" = 'SCHEDULED'
      ${versionCondition};
  `;

  return result > 0;
}

export async function transitionEmailStatus(
  id: string,
  expectedCurrentStatus: EmailStatus,
  targetStatus: EmailStatus,
  expectedVersion: number,
  options?: {
    failureReason?: string;
    sentAt?: Date;
    scheduledAt?: Date;
  }
): Promise<boolean> {
  assertValidTransition(expectedCurrentStatus, targetStatus);

  const result = await prisma.$executeRaw`
    UPDATE "EmailSchedule"
    SET "status" = ${targetStatus}::"EmailStatus",
        "sentAt" = CASE
          WHEN ${options?.sentAt !== undefined} THEN ${options?.sentAt || null}
          ELSE "sentAt"
        END,
        "scheduledAt" = CASE
          WHEN ${options?.scheduledAt !== undefined} THEN ${options?.scheduledAt || null}
          ELSE "scheduledAt"
        END,
        "failedAt" = CASE
          WHEN ${targetStatus}::"EmailStatus" = 'FAILED' THEN NOW()
          ELSE "failedAt"
        END,
        "failureReason" = CASE
          WHEN ${options?.failureReason !== undefined} THEN ${options?.failureReason || null}
          ELSE "failureReason"
        END,
        "version" = "version" + 1,
        "updatedAt" = NOW()
    WHERE "id" = ${id}
      AND "status" = ${expectedCurrentStatus}::"EmailStatus"
      AND "version" = ${expectedVersion};
  `;

  return result > 0;
}
