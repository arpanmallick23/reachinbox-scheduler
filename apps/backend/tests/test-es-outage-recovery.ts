import '../src/config/env.js';
import { prisma, EmailStatus, IndexingStatus } from '../src/db/prisma.js';
import { markEmailScheduleSentWithIndexing } from '../src/services/outbox-indexing.service.js';
import { ElasticsearchService, EmailIndexDocument } from '../src/services/elasticsearch.service.js';

async function runElasticsearchOutageRecoveryTest() {
  console.log('=== TEST 2: ELASTICSEARCH OUTAGE & RESILIENT RECOVERY AUDIT ===');

  const user = await prisma.user.upsert({
    where: { email: 'es_outage_user@reachinbox.local' },
    update: {},
    create: { email: 'es_outage_user@reachinbox.local', name: 'ES Outage Tester' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'es_outage_sender@reachinbox.local' } },
    update: {},
    create: { userId: user.id, email: 'es_outage_sender@reachinbox.local' },
  });

  // 1. Deliver an email while Elasticsearch is DOWN (simulated cluster downtime)
  console.log('\n[1] Simulating Email delivery while Elasticsearch cluster is OFFLINE...');
  const schedule = await prisma.emailSchedule.create({
    data: {
      userId: user.id,
      senderId: sender.id,
      subject: 'Quarterly Financial Report Q4 (Delivered during ES Outage)',
      body: '<p>Critical revenue numbers delivered while search engine was down.</p>',
      scheduledAt: new Date(),
      status: EmailStatus.PROCESSING,
      recipients: { create: [{ email: 'investor_relations@reachinbox.local' }] },
    },
  });

  const indexingDoc: any = {
    id: schedule.id,
    userId: user.id,
    senderId: sender.id,
    senderEmail: sender.email,
    recipientEmails: ['investor_relations@reachinbox.local'],
    subject: schedule.subject,
    body: schedule.body,
    status: EmailStatus.SENT,
    scheduledAt: schedule.scheduledAt.toISOString(),
    sentAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    previewUrl: 'https://ethereal.email/message/test-es-outage',
  };

  // Atomic database transaction: SENT status committed, IndexingEvent staged as PENDING
  await markEmailScheduleSentWithIndexing(schedule.id, schedule.version, indexingDoc);

  // Verify PostgreSQL state: delivery succeeded and event was safely queued
  const dbRecord = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
  const eventRecord = await prisma.indexingEvent.findUniqueOrThrow({ where: { scheduleId: schedule.id } });

  console.log(`[2] PostgreSQL EmailSchedule status: ${dbRecord.status}`);
  console.log(`[3] PostgreSQL IndexingEvent status: ${eventRecord.status}, attempts: ${eventRecord.attempts}`);

  if (dbRecord.status !== EmailStatus.SENT || eventRecord.status !== IndexingStatus.PENDING) {
    throw new Error('Atomic transaction failed to record SENT and PENDING IndexingEvent');
  }

  // 2. Mock Elasticsearch instance with configurable health toggle
  let isElasticsearchUp = false;
  const inMemoryESStore = new Map<string, EmailIndexDocument>();

  const testESService = new ElasticsearchService();

  // Override indexEmailSchedule to simulate offline cluster followed by online recovery
  (testESService as any).indexEmailSchedule = async (doc: EmailIndexDocument) => {
    if (!isElasticsearchUp) {
      return false;
    }
    inMemoryESStore.set(doc.id, doc);
    return true;
  };

  // Override searchEmails to search the recovered document store
  (testESService as any).searchEmails = async (userId: string, queryText: string) => {
    if (!isElasticsearchUp) {
      return { total: 0, hits: [], source: 'POSTGRESQL_FALLBACK' };
    }
    const hits = Array.from(inMemoryESStore.values()).filter(
      doc => doc.userId === userId && (doc.subject.includes(queryText) || doc.recipientEmails.some(r => r.includes(queryText)))
    );
    return { total: hits.length, hits, source: 'ELASTICSEARCH' };
  };

  // 3. Trigger recovery loop while ES is still DOWN -> should handle error gracefully and backoff
  console.log('\n[4] Running durable recovery loop while Elasticsearch is DOWN...');
  try {
    await testESService.processPendingIndexingEvents(10);
  } catch (err: any) {
    console.error('Unexpected unhandled error from recovery loop:', err);
  }

  const failedEvent = await prisma.indexingEvent.findUniqueOrThrow({ where: { scheduleId: schedule.id } });
  console.log(`[5] Event status after failed sync attempt: ${failedEvent.status}, attempts: ${failedEvent.attempts}`);
  console.log(`[6] Recorded error in DB: ${failedEvent.lastError}`);

  if (failedEvent.attempts !== 1 || failedEvent.status !== IndexingStatus.PENDING) {
    throw new Error('Expected event to remain PENDING with attempts=1 and lastError logged');
  }

  // 4. Bring Elasticsearch ONLINE (simulating cluster restart)
  console.log('\n[7] Bringing Elasticsearch cluster back ONLINE (simulating reboot)...');
  isElasticsearchUp = true;

  // Reset nextRetryAt to NOW() to simulate backoff window elapsing
  await prisma.indexingEvent.update({
    where: { scheduleId: schedule.id },
    data: { nextRetryAt: new Date(Date.now() - 1000) }
  });

  // Run the background recovery worker
  console.log('[8] Running background recovery loop with cluster restored...');
  await testESService.processPendingIndexingEvents(10);

  const syncedEvent = await prisma.indexingEvent.findUniqueOrThrow({ where: { scheduleId: schedule.id } });
  console.log(`[9] Event status after recovery: ${syncedEvent.status}, completedAt: ${syncedEvent.completedAt?.toISOString()}`);

  if (syncedEvent.status !== IndexingStatus.COMPLETED) {
    throw new Error(`Expected COMPLETED status after recovery, got ${syncedEvent.status}`);
  }

  // 5. Query Elasticsearch for the recovered document
  console.log('[10] Searching Elasticsearch for recovered email by subject keyword "Financial Report"...');
  const searchResult: any = await testESService.searchEmails(user.id, 'Financial Report');
  console.log(`[11] Search Results: total = ${searchResult.total}, source = ${searchResult.source}`);
  console.log(`Found Document Subject: "${searchResult.hits?.[0]?.subject || searchResult.data?.[0]?.subject}"`);

  if (searchResult.total !== 1) {
    throw new Error('Elasticsearch search failed to return recovered email document');
  }

  console.log('\n✅ TEST 2 (ELASTICSEARCH OUTAGE & RESILIENT RECOVERY) VERIFIED SUCCESSFULLY');
  await prisma.$disconnect();
  process.exit(0);
}

runElasticsearchOutageRecoveryTest().catch(async (e) => {
  console.error('Test 2 failed:', e);
  await prisma.$disconnect();
  process.exit(1);
});
