import '../src/config/env.js';
import { prisma, EmailStatus, IndexingStatus } from '../src/db/prisma.js';
import { ElasticsearchService, EmailIndexDocument } from '../src/services/elasticsearch.service.js';

async function testDurableIndexing() {
  console.log('=== TESTING DURABLE ELASTICSEARCH INDEXING & RECOVERY ===');

  const esService = new ElasticsearchService();
  const scheduleId = `sched-durable-${Date.now()}`;

  const doc: EmailIndexDocument = {
    id: scheduleId,
    userId: 'usr-durable-123',
    senderId: 'snd-durable-123',
    senderEmail: 'durable@reachinbox.local',
    recipientEmails: ['recipient_durable@example.com'],
    subject: 'Durable Recovery Test',
    body: 'Verifying persistent PostgreSQL staging and restart recovery.',
    status: EmailStatus.SENT,
    scheduledAt: new Date().toISOString(),
    sentAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 1. Stage indexing event in PostgreSQL (Simulating Elasticsearch outage)
  console.log('\n--- Step 1: Stage event in PostgreSQL (Elasticsearch is offline) ---');
  await esService.stageAndIndex(doc);

  const staged = await prisma.indexingEvent.findUnique({
    where: { scheduleId },
  });
  console.log(`Staged Event ID: ${staged?.id}, Status: ${staged?.status}, Schedule ID: ${staged?.scheduleId}`);
  if (!staged || staged.status !== IndexingStatus.PENDING) {
    throw new Error('Event was not staged in PENDING status in PostgreSQL');
  }
  console.log('✅ Event successfully staged in PostgreSQL.');

  // 2. Simulate Outage & Bounded Exponential Backoff
  console.log('\n--- Step 2: Simulate Outage & Exponential Backoff Increment ---');
  // Process pending when ES is offline
  await esService.processPendingIndexingEvents();

  const afterFail = await prisma.indexingEvent.findUnique({
    where: { scheduleId },
  });
  console.log(`After Outage Tick - Attempts: ${afterFail?.attempts}, Status: ${afterFail?.status}, NextRetryAt: ${afterFail?.nextRetryAt}`);
  if (afterFail?.attempts !== 1 || afterFail?.status !== IndexingStatus.PENDING) {
    throw new Error('Attempts count was not incremented or status changed unexpectedly');
  }
  console.log('✅ Bounded exponential backoff attempt increment verified.');

  // 3. Simulate Backend Restart & Recovery
  console.log('\n--- Step 3: Simulate Backend Restart & Recovery ---');
  // Stop existing instance and instantiate a new service (simulating clean boot)
  const recoveredService = new ElasticsearchService();

  // Reset nextRetryAt to now to simulate timer firing on reboot
  await prisma.indexingEvent.update({
    where: { scheduleId },
    data: { nextRetryAt: new Date(Date.now() - 1000) },
  });

  // Mock successful ES connection on recovery
  (recoveredService as any).indexEmailSchedule = async () => true;

  const recoveredCount = await recoveredService.processPendingIndexingEvents();
  console.log(`Recovered and indexed count: ${recoveredCount}`);

  const completed = await prisma.indexingEvent.findUnique({
    where: { scheduleId },
  });
  console.log(`Final Event Status: ${completed?.status}, CompletedAt: ${completed?.completedAt}`);

  if (completed?.status !== IndexingStatus.COMPLETED || !completed?.completedAt) {
    throw new Error('Event was not marked COMPLETED upon recovery!');
  }

  console.log('✅ Step 3 Passed: Persistent event recovered and marked COMPLETED upon restoration.');
  console.log('\n=== DURABLE ELASTICSEARCH RECOVERY TEST PASSED ===');
  process.exit(0);
}

testDurableIndexing().catch((err) => {
  console.error('\n❌ Durable Indexing Test Failed:', err);
  process.exit(1);
});
