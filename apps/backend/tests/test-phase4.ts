import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';
import { RateLimiterService } from '../src/services/rate-limiter.service.js';
import { MailerService } from '../src/services/mailer.service.js';
import { createEmailScheduleWithOutbox, processOutboxBatch, claimEmailScheduleForProcessing, transitionEmailStatus } from '../src/services/outbox.service.js';
import { Queue, Worker, Job } from 'bullmq';

async function runTests() {
  console.log('--- Starting Phase 4 Integration Tests ---');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;
  let queue: Queue | null = null;
  let worker: Worker | null = null;

  try {
    // 1. Spin up embedded Redis instance for rigorous testing
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    console.log(`[Setup] In-memory Redis running on ${host}:${port}`);

    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });
    const pong = await redisClient.ping();
    console.log(`[Setup] Redis ping verified: ${pong}`);

    // 2. Setup Database fixtures (User & Sender)
    const testUser = await prisma.user.upsert({
      where: { email: 'phase4_test@reachinbox.local' },
      update: {},
      create: {
        email: 'phase4_test@reachinbox.local',
        name: 'Phase 4 Tester',
      },
    });

    const testSender = await prisma.emailSender.upsert({
      where: {
        userId_email: {
          userId: testUser.id,
          email: 'sender@reachinbox.local',
        },
      },
      update: {
        hourlyLimit: 2, // Low limit to test throttling
        minIntervalMs: 1000,
      },
      create: {
        userId: testUser.id,
        email: 'sender@reachinbox.local',
        name: 'Test Sender',
        hourlyLimit: 2,
        minIntervalMs: 1000,
      },
    });

    console.log(`[Fixture] Seeded User (${testUser.id}) and Sender (${testSender.id})`);

    // 3. Test Rate Limiter (Atomic Lua Script)
    console.log('\n--- Test 1: Atomic Lua Rate Limiter ---');
    const rateLimiter = new RateLimiterService(redisClient);

    const check1 = await rateLimiter.checkAndAcquire(testSender.email, 'job-1', 2, 1000);
    console.log('Attempt 1 (allowed):', check1.allowed, check1.reason);
    if (!check1.allowed) throw new Error('Attempt 1 should be allowed');

    const check2 = await rateLimiter.checkAndAcquire(testSender.email, 'job-2', 2, 1000);
    console.log('Attempt 2 (min interval violation expected):', check2.allowed, check2.reason, `delay: ${check2.delayMs}ms`);
    if (check2.allowed || check2.reason !== 'MIN_INTERVAL_VIOLATION') {
      throw new Error('Attempt 2 should trigger MIN_INTERVAL_VIOLATION');
    }

    // Wait past minInterval
    await new Promise((r) => setTimeout(r, 1100));
    const check3 = await rateLimiter.checkAndAcquire(testSender.email, 'job-3', 2, 1000);
    console.log('Attempt 3 (allowed after delay):', check3.allowed, check3.reason);
    if (!check3.allowed) throw new Error('Attempt 3 should be allowed');

    // Attempt 4 should hit hourly limit (since limit is 2)
    await new Promise((r) => setTimeout(r, 1100));
    const check4 = await rateLimiter.checkAndAcquire(testSender.email, 'job-4', 2, 1000);
    console.log('Attempt 4 (hourly limit exceeded expected):', check4.allowed, check4.reason, `delay: ${check4.delayMs}ms`);
    if (check4.allowed || check4.reason !== 'HOURLY_LIMIT_EXCEEDED') {
      throw new Error('Attempt 4 should trigger HOURLY_LIMIT_EXCEEDED');
    }

    // 4. Test Nodemailer with Ethereal SMTP
    console.log('\n--- Test 2: Nodemailer Ethereal SMTP Delivery ---');
    const mailer = new MailerService();
    const mailResult = await mailer.sendMail(
      testSender.email,
      ['recipient1@example.com', 'recipient2@example.com'],
      'Phase 4 Test Email',
      'This is an automated delivery test verifying Ethereal SMTP delivery.'
    );
    console.log(`[SMTP Success] Message ID: ${mailResult.messageId}`);
    console.log(`[SMTP Success] Ethereal Preview URL: ${mailResult.previewUrl}`);
    console.log(`[SMTP Success] Duration: ${mailResult.durationMs}ms`);
    if (!mailResult.messageId) throw new Error('SMTP messageId missing');

    // 5. Test Transactional Outbox + BullMQ Queue
    console.log('\n--- Test 3: Transactional Outbox to BullMQ Enqueue ---');
    const testQueueName = `test-email-queue-${Date.now()}`;
    queue = new Queue(testQueueName, { connection: redisClient });

    const scheduleRes = await createEmailScheduleWithOutbox({
      userId: testUser.id,
      senderId: testSender.id,
      recipientEmails: ['test1@example.com', 'test2@example.com'],
      subject: 'Outbox to Queue Integration',
      body: 'Testing transactional persistence and queue delivery.',
      scheduledAt: new Date(),
    });
    console.log(`Created schedule: ${scheduleRes.scheduleId}, outbox event: ${scheduleRes.outboxEventId}`);

    // Process outbox batch into BullMQ
    const publishedCount = await processOutboxBatch(async (events) => {
      for (const ev of events) {
        await queue!.add(ev.eventType, ev.payload, {
          jobId: ev.aggregateId, // Deterministic Job ID
          delay: 0,
        });
      }
    });
    console.log(`Published ${publishedCount} event(s) to BullMQ`);
    if (publishedCount === 0) throw new Error('Expected at least 1 published outbox event');

    // 6. Test Worker Processing & Atomic State Guarding
    console.log('\n--- Test 4: BullMQ Worker Delivery & State Transition ---');
    let emailDelivered = false;

    worker = new Worker(
      testQueueName,
      async (job: Job) => {
        const payload = job.data;
        console.log(`[Worker] Received job: ${job.id}`);

        // Atomic claim
        const claimed = await claimEmailScheduleForProcessing(payload.scheduleId);
        if (!claimed) {
          console.log('[Worker] Job already claimed or not SCHEDULED. Aborting.');
          return;
        }

        // Send Email
        const res = await mailer.sendMail(payload.senderEmail, payload.recipients, payload.subject, payload.body);

        // Record Attempt
        await prisma.emailDeliveryAttempt.create({
          data: {
            emailScheduleId: payload.scheduleId,
            attemptNumber: 1,
            status: DeliveryAttemptStatus.SUCCESS,
            etherealMessageId: res.messageId,
            previewUrl: res.previewUrl,
            durationMs: res.durationMs,
          },
        });

        // Transition to SENT with optimistic locking
        const scheduleRecord = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: payload.scheduleId } });
        await transitionEmailStatus(
          payload.scheduleId,
          EmailStatus.PROCESSING,
          EmailStatus.SENT,
          scheduleRecord.version,
          { sentAt: new Date() }
        );

        emailDelivered = true;
        console.log(`[Worker] Email schedule ${payload.scheduleId} successfully marked SENT`);
      },
      { connection: redisClient, concurrency: 2 }
    );

    // Wait for worker to pick up and process
    for (let i = 0; i < 20; i++) {
      if (emailDelivered) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    if (!emailDelivered) throw new Error('Worker failed to deliver email within timeout');

    // Verify DB state
    const finalRecord = await prisma.emailSchedule.findUnique({
      where: { id: scheduleRes.scheduleId },
      include: { deliveryAttempts: true, recipients: true },
    });
    console.log(`Final DB Status: ${finalRecord?.status}, Version: ${finalRecord?.version}, Attempts: ${finalRecord?.deliveryAttempts.length}`);
    if (finalRecord?.status !== EmailStatus.SENT) throw new Error('Schedule record should be SENT');

    // 7. Test Duplicate Prevention (Re-enqueue same aggregateId)
    console.log('\n--- Test 5: Duplicate Prevention via Atomic Claim ---');
    // Try to claim again when status is already SENT
    const duplicateClaim = await claimEmailScheduleForProcessing(scheduleRes.scheduleId);
    console.log(`Duplicate claim allowed: ${duplicateClaim} (expected: false)`);
    if (duplicateClaim) throw new Error('Duplicate claim should have been rejected');

    console.log('\n=== ALL PHASE 4 INTEGRATION TESTS PASSED ===');
    process.exit(0);
  } finally {
    if (worker) await worker.close();
    if (queue) await queue.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

runTests().catch((err) => {
  console.error('\n❌ Test Suite Failed:', err);
  process.exit(1);
});
