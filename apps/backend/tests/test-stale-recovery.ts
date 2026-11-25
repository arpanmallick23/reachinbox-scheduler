import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { Queue } from 'bullmq';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';
import { StaleRecoveryService } from '../src/services/stale-recovery.service.js';
import { createEmailScheduleWithOutbox, claimEmailScheduleForProcessing } from '../src/services/outbox.service.js';

async function testStaleRecovery() {
  console.log('=== TESTING STALE PROCESSING RECOVERY UNDER WORKER CRASH ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const queue = new Queue('test-stale-queue', { connection: redisClient });
    const staleRecoveryService = new StaleRecoveryService(queue);

  const user = await prisma.user.upsert({
    where: { email: 'stale_audit_user@reachinbox.local' },
    update: {},
    create: { email: 'stale_audit_user@reachinbox.local', name: 'Stale Audit User' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'stale_sender@reachinbox.local' } },
    update: {},
    create: { userId: user.id, email: 'stale_sender@reachinbox.local' },
  });

  // TEST CASE 1: Worker crashed pre-SMTP while in PROCESSING
  console.log('\n--- Case 1: Worker crashed mid-execution before SMTP call ---');
  const sched1 = await createEmailScheduleWithOutbox({
    userId: user.id,
    senderId: sender.id,
    recipientEmails: ['crash_pre_smtp@example.com'],
    subject: 'Pre-SMTP Crash Recovery',
    body: 'Body',
    scheduledAt: new Date(),
  });

  // Worker claims the schedule atomically
  const schedRecord1 = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: sched1.scheduleId } });
  await claimEmailScheduleForProcessing(sched1.scheduleId, schedRecord1.version);

  // Set processingStartedAt to 70 seconds ago to simulate stale lock
  await prisma.emailSchedule.update({
    where: { id: sched1.scheduleId },
    data: { processingStartedAt: new Date(Date.now() - 70000) },
  });

  console.log('Simulated worker kill mid-execution. Record stuck in PROCESSING for 70s.');

  // Run recovery service tick
  const recoveredCase1 = await staleRecoveryService.recoverStaleProcessingEmails(60000);
  console.log(`Recovered count: ${recoveredCase1}`);

  const schedAfterRecovery1 = await prisma.emailSchedule.findUniqueOrThrow({
    where: { id: sched1.scheduleId },
    include: { deliveryAttempts: true },
  });

  console.log(`Schedule Status after recovery: ${schedAfterRecovery1.status}`);
  console.log(`Delivery attempts logged: ${schedAfterRecovery1.deliveryAttempts.length}`);
  console.log(`Last attempt details: ${schedAfterRecovery1.deliveryAttempts[0]?.errorDetails}`);

  if (schedAfterRecovery1.status !== EmailStatus.SCHEDULED || schedAfterRecovery1.deliveryAttempts.length !== 1) {
    throw new Error('Case 1 recovery failed: schedule should be reverted to SCHEDULED with audit log');
  }
  console.log('✅ Case 1 Passed: Crashed worker schedule safely reverted to SCHEDULED for retry.');

  // TEST CASE 2: Worker crashed post-SMTP (SMTP accepted, but process killed before DB marked SENT)
  console.log('\n--- Case 2: Worker crashed post-SMTP (delivery succeeded but DB write died) ---');
  const sched2 = await createEmailScheduleWithOutbox({
    userId: user.id,
    senderId: sender.id,
    recipientEmails: ['crash_post_smtp@example.com'],
    subject: 'Post-SMTP Crash Recovery',
    body: 'Body',
    scheduledAt: new Date(),
  });

  const schedRecord2 = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: sched2.scheduleId } });
  await claimEmailScheduleForProcessing(sched2.scheduleId, schedRecord2.version);

  // Simulate attempt was recorded in DB but server died right before transition to SENT
  await prisma.emailDeliveryAttempt.create({
    data: {
      emailScheduleId: sched2.scheduleId,
      attemptNumber: 1,
      status: DeliveryAttemptStatus.SUCCESS,
      etherealMessageId: '<real-confirmed-smtp-msg-id-12345@ethereal.email>',
      previewUrl: 'https://ethereal.email/message/12345',
      durationMs: 1200,
    },
  });

  // Make processingStartedAt stale (70s ago)
  await prisma.emailSchedule.update({
    where: { id: sched2.scheduleId },
    data: { processingStartedAt: new Date(Date.now() - 70000) },
  });

  // Run recovery service tick
  const recoveredCase2 = await staleRecoveryService.recoverStaleProcessingEmails(60000);
  console.log(`Case 2 Recovered count: ${recoveredCase2}`);

  const schedAfterRecovery2 = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: sched2.scheduleId } });
  console.log(`Schedule 2 Status after recovery: ${schedAfterRecovery2.status}`);

  if (schedAfterRecovery2.status !== EmailStatus.SENT) {
    throw new Error('Case 2 recovery failed: should have reconciled to SENT based on confirmed Ethereal message ID');
  }
  console.log('✅ Case 2 Passed: Post-SMTP crash reconciled to SENT without double-sending.');

    console.log('\n=== ALL STALE RECOVERY AUDITS PASSED ===');
    process.exit(0);
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

testStaleRecovery().catch((err) => {
  console.error('\n❌ Stale Recovery Test Failed:', err);
  process.exit(1);
});
