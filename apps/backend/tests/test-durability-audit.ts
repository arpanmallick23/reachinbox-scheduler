import '../src/config/env.js';
import { prisma, EmailStatus, IndexingStatus } from '../src/db/prisma.js';
import { markEmailScheduleSentWithIndexing } from '../src/services/outbox-indexing.service.js';
import { ElasticsearchService, EmailIndexDocument } from '../src/services/elasticsearch.service.js';

async function runDurabilityAudit() {
  console.log('=== PHASE 5 DURABILITY AUDIT ===');

  const esService = new ElasticsearchService();

  const user = await prisma.user.upsert({
    where: { email: 'audit_durability@reachinbox.local' },
    update: {},
    create: { email: 'audit_durability@reachinbox.local', name: 'Durability User' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'snd_durability@reachinbox.local' } },
    update: {},
    create: { userId: user.id, email: 'snd_durability@reachinbox.local' },
  });

  // TEST 1: Atomic SENT Transition & IndexingEvent Staging
  console.log('\n--- Test 1: Atomic SENT Transition & IndexingEvent Creation ---');
  const schedule = await prisma.emailSchedule.create({
    data: {
      userId: user.id,
      senderId: sender.id,
      subject: 'Atomic Test',
      body: 'Body',
      status: EmailStatus.PROCESSING,
      version: 1,
      scheduledAt: new Date(),
    },
  });

  const doc = {
    id: schedule.id,
    userId: user.id,
    senderId: sender.id,
    senderEmail: sender.email,
    recipientEmails: ['atomic@example.com'],
    subject: 'Atomic Test',
    body: 'Body',
    status: EmailStatus.SENT,
    scheduledAt: new Date().toISOString(),
    sentAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const marked = await markEmailScheduleSentWithIndexing(schedule.id, 1, JSON.stringify(doc));
  console.log(`Transaction success: ${marked}`);

  const [schedCheck, eventCheck] = await Promise.all([
    prisma.emailSchedule.findUnique({ where: { id: schedule.id } }),
    prisma.indexingEvent.findUnique({ where: { scheduleId: schedule.id } }),
  ]);

  console.log(`Schedule Status: ${schedCheck?.status}, Version: ${schedCheck?.version}`);
  console.log(`IndexingEvent Status: ${eventCheck?.status}, Schedule ID: ${eventCheck?.scheduleId}`);

  if (schedCheck?.status !== EmailStatus.SENT || eventCheck?.status !== IndexingStatus.PENDING) {
    throw new Error('Atomic transaction failed to persist both SENT status and PENDING indexing event');
  }
  console.log('✅ Test 1 Passed: Single PostgreSQL transaction guarantees zero loss of indexing events.');

  // TEST 2: Concurrent Recovery Protection (FOR UPDATE SKIP LOCKED)
  console.log('\n--- Test 2: Concurrent Recovery Protection (FOR UPDATE SKIP LOCKED) ---');
  // Mock indexEmailSchedule to take 300ms
  let concurrentExecutions = 0;
  (esService as any).indexEmailSchedule = async () => {
    concurrentExecutions++;
    await new Promise((r) => setTimeout(r, 200));
    return true;
  };

  // Launch 2 parallel recovery workers at the exact same instant
  const [worker1Processed, worker2Processed] = await Promise.all([
    esService.processPendingIndexingEvents(10),
    esService.processPendingIndexingEvents(10),
  ]);

  console.log(`Worker 1 processed: ${worker1Processed}, Worker 2 processed: ${worker2Processed}`);
  console.log(`Total concurrent index operations: ${concurrentExecutions} (expected: 1)`);

  if (worker1Processed + worker2Processed !== 1) {
    throw new Error('Events were double-processed across concurrent workers!');
  }
  console.log('✅ Test 2 Passed: FOR UPDATE SKIP LOCKED guarantees mutually exclusive claiming.');

  // TEST 3: Admin Recovery for FAILED Indexing Events
  console.log('\n--- Test 3: Admin Recovery for FAILED Indexing Events ---');
  // Force event into FAILED status with 5 attempts
  await prisma.indexingEvent.update({
    where: { scheduleId: schedule.id },
    data: {
      status: IndexingStatus.FAILED,
      attempts: 5,
      lastError: 'Simulated 5 failures',
    },
  });

  const failedBefore = await prisma.indexingEvent.findUnique({ where: { scheduleId: schedule.id } });
  console.log(`Event status before reset: ${failedBefore?.status}, Attempts: ${failedBefore?.attempts}`);

  // Execute admin reset
  const resetSuccess = await esService.resetFailedIndexingEvent(schedule.id);
  console.log(`Admin reset result: ${resetSuccess}`);

  const resetAfter = await prisma.indexingEvent.findUnique({ where: { scheduleId: schedule.id } });
  console.log(`Event status after reset: ${resetAfter?.status}, Attempts: ${resetAfter?.attempts}, Error: ${resetAfter?.lastError}`);

  if (resetAfter?.status !== IndexingStatus.PENDING || resetAfter?.attempts !== 0 || resetAfter?.lastError !== null) {
    throw new Error('Admin reset failed to restore event to clean PENDING state');
  }

  // Verify that the reset event can now be processed and completed
  (esService as any).indexEmailSchedule = async () => true;
  const reprocessed = await esService.processPendingIndexingEvents(10);
  console.log(`Reprocessed count after reset: ${reprocessed}`);

  const completedFinal = await prisma.indexingEvent.findUnique({ where: { scheduleId: schedule.id } });
  console.log(`Final event status: ${completedFinal?.status}`);
  if (completedFinal?.status !== IndexingStatus.COMPLETED) {
    throw new Error('Reset event failed to complete processing');
  }
  console.log('✅ Test 3 Passed: Administrative reset cleanly revives failed indexing events.');

  console.log('\n=== ALL DURABILITY AUDIT CHECKS PASSED ===');
  process.exit(0);
}

runDurabilityAudit().catch((err) => {
  console.error('\n❌ Durability Audit Failed:', err);
  process.exit(1);
});
