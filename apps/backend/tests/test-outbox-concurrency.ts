import '../src/config/env.js';
import { prisma, OutboxStatus } from '../src/db/prisma.js';
import { createEmailScheduleWithOutbox, processOutboxBatch, OutboxEventRecord } from '../src/services/outbox.service.js';

async function runOutboxConcurrencyTest() {
  console.log('=== TEST 5: TRANSACTIONAL OUTBOX CONCURRENCY & INTERRUPT RECOVERY ===');

  // Generate unique run ID to strictly isolate test records from any historical runs
  const runId = `run_${Date.now()}`;

  const user = await prisma.user.upsert({
    where: { email: `outbox_${runId}@reachinbox.local` },
    update: {},
    create: { email: `outbox_${runId}@reachinbox.local`, name: 'Outbox Concurrency Tester' }
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: `sender_${runId}@reachinbox.local` } },
    update: {},
    create: { userId: user.id, email: `sender_${runId}@reachinbox.local` }
  });

  // Step 1: Create exactly 10 schedules with transactional outbox events for this run
  console.log('[1] Creating exactly 10 outbox events in PostgreSQL...');
  const scheduleIds: string[] = [];
  const createdOutboxEventIds = new Set<string>();

  for (let i = 0; i < 10; i++) {
    const res = await createEmailScheduleWithOutbox({
      userId: user.id,
      senderId: sender.id,
      recipientEmails: [`recipient_${i}_${runId}@example.com`],
      subject: `Outbox Concurrency Test ${i} [${runId}]`,
      body: `Payload ${i}`,
      scheduledAt: new Date()
    });
    scheduleIds.push(res.scheduleId);
    createdOutboxEventIds.add(res.outboxEventId);
  }

  console.log(`Created 10 outbox event IDs:`, Array.from(createdOutboxEventIds));

  // Step 2: Concurrently run 3 dispatcher workers claiming batches
  console.log('[2] Running 3 concurrent dispatchers with FOR UPDATE SKIP LOCKED...');
  const publishedEventIds = new Set<string>();
  let duplicatePublishCount = 0;

  const mockPublisher = async (workerId: number, events: OutboxEventRecord[]) => {
    for (const ev of events) {
      if (publishedEventIds.has(ev.id)) {
        duplicatePublishCount++;
        console.error(`[Worker ${workerId}] DUPLICATE CLAIM DETECTED for OutboxEvent ${ev.id}`);
      } else {
        publishedEventIds.add(ev.id);
      }
    }
    // Simulate slight publish network latency
    await new Promise(r => setTimeout(r, 50));
  };

  const dispatchResults = await Promise.all([
    processOutboxBatch(async (events) => mockPublisher(1, events), 5),
    processOutboxBatch(async (events) => mockPublisher(2, events), 5),
    processOutboxBatch(async (events) => mockPublisher(3, events), 5),
  ]);

  console.log(`[3] Batches processed by concurrent workers:`, dispatchResults);
  const totalProcessed = dispatchResults.reduce((a, b) => a + b, 0);
  console.log(`[4] Total events claimed across workers: ${totalProcessed}`);
  console.log(`[5] Unique events published from this batch: ${publishedEventIds.size}`);
  console.log(`[6] Duplicate publish claims: ${duplicatePublishCount}`);

  if (duplicatePublishCount > 0) {
    throw new Error('Concurrency violation: same OutboxEvent was claimed by multiple workers!');
  }
  if (publishedEventIds.size !== 10 || totalProcessed !== 10) {
    throw new Error(`Expected exactly 10 events processed, got totalProcessed=${totalProcessed}, unique=${publishedEventIds.size}`);
  }

  // Step 3: Simulate dispatcher crash / interruption during publish
  console.log('[7] Simulating dispatcher crash/failure mid-publish on a new event...');
  const failingSchedule = await createEmailScheduleWithOutbox({
    userId: user.id,
    senderId: sender.id,
    recipientEmails: [`failing_publish_${runId}@example.com`],
    subject: `Simulated Crash Event [${runId}]`,
    body: 'Crash Payload',
    scheduledAt: new Date()
  });

  // Deliberately fail the publisher
  try {
    await processOutboxBatch(async () => {
      throw new Error('Simulated Redis network crash during publish');
    }, 10);
  } catch (err: any) {
    console.log(`[8] Caught expected dispatcher failure: "${err.message}"`);
  }

  // Check outbox event status in DB
  const crashedEvent = await prisma.outboxEvent.findFirstOrThrow({
    where: { aggregateId: failingSchedule.scheduleId }
  });
  console.log(`[9] Crashed event status in DB: ${crashedEvent.status}, attempts: ${crashedEvent.attempts}`);
  if (crashedEvent.attempts !== 1 || crashedEvent.status !== OutboxStatus.PENDING) {
    throw new Error(`Expected event to remain PENDING with attempts=1, got status=${crashedEvent.status}, attempts=${crashedEvent.attempts}`);
  }

  // Step 4: Verify automatic recovery on subsequent dispatcher tick
  console.log('[10] Running recovery dispatcher tick after interruption...');
  let recovered = false;
  await processOutboxBatch(async (events) => {
    const found = events.find(e => e.aggregateId === failingSchedule.scheduleId);
    if (found) {
      recovered = true;
      console.log(`[11] Successfully recovered and published event ${found.id} on subsequent tick!`);
    }
  }, 10);

  if (!recovered) {
    throw new Error('Failed to recover interrupted outbox event!');
  }

  const finalRecoveredEvent = await prisma.outboxEvent.findFirstOrThrow({
    where: { aggregateId: failingSchedule.scheduleId }
  });
  console.log(`[12] Final recovered event status in DB: ${finalRecoveredEvent.status}`);
  if (finalRecoveredEvent.status !== OutboxStatus.PUBLISHED) {
    throw new Error(`Expected PUBLISHED status, got ${finalRecoveredEvent.status}`);
  }

  console.log('✅ TEST 5 (OUTBOX CONCURRENCY & RECOVERY) PASSED CLEANLY WITH ZERO DISCREPANCY');
  await prisma.$disconnect();
}

runOutboxConcurrencyTest().catch(async (e) => {
  console.error('Test 5 failed:', e);
  await prisma.$disconnect();
  process.exit(1);
});
