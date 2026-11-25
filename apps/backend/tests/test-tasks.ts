import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';
import { RateLimiterService } from '../src/services/rate-limiter.service.js';
import { createEmailScheduleWithOutbox, claimEmailScheduleForProcessing, transitionEmailStatus } from '../src/services/outbox.service.js';
import { Queue, Worker, Job } from 'bullmq';

async function runTasks() {
  console.log('=== VERIFYING TASKS: BULLMQ RETRIES & HOURLY RATE LIMIT ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const user = await prisma.user.upsert({
      where: { email: 'task_verify@reachinbox.local' },
      update: {},
      create: { email: 'task_verify@reachinbox.local', name: 'Task Verify User' },
    });

    const sender = await prisma.emailSender.upsert({
      where: { userId_email: { userId: user.id, email: 'task_sender@reachinbox.local' } },
      update: {},
      create: { userId: user.id, email: 'task_sender@reachinbox.local' },
    });

    // TASK 1: BullMQ retry count (attempts: 3)
    console.log('\n--- Task 1: BullMQ 3-Attempt Retry Verification ---');
    const queueName = `verify-retry-queue-${Date.now()}`;
    const queue = new Queue(queueName, { connection: redisClient });

    const schedule = await createEmailScheduleWithOutbox({
      userId: user.id,
      senderId: sender.id,
      recipientEmails: ['retry3@example.com'],
      subject: 'Retry 3 Test',
      body: 'Verify exactly 3 attempts',
      scheduledAt: new Date(),
    });

    const executionLog: Array<{ attempt: number; attemptsMade: number; statusBefore: string }> = [];

    const worker = new Worker(
      queueName,
      async (job: Job) => {
        const sched = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule.scheduleId } });
        executionLog.push({
          attempt: executionLog.length + 1,
          attemptsMade: job.attemptsMade,
          statusBefore: sched.status,
        });

        console.log(`[Worker] Attempt #${executionLog.length} (job.attemptsMade = ${job.attemptsMade}), DB status = ${sched.status}, version = ${sched.version}`);

        // Claim atomically
        const claimed = await claimEmailScheduleForProcessing(schedule.scheduleId, sched.version);
        if (!claimed) {
          throw new Error(`Failed to claim schedule on attempt ${executionLog.length}`);
        }

        const maxRetries = job.opts.attempts || 3;
        const isTerminalAttempt = job.attemptsMade + 1 >= maxRetries;

        if (isTerminalAttempt) {
          await transitionEmailStatus(
            schedule.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.FAILED,
            sched.version + 1,
            { failureReason: 'Simulated 3rd attempt failure' }
          );
        } else {
          await transitionEmailStatus(
            schedule.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.SCHEDULED,
            sched.version + 1
          );
        }

        throw new Error(`Simulated Failure #${executionLog.length}`);
      },
      { connection: redisClient }
    );

    await queue.add('EMAIL_SCHEDULED', { scheduleId: schedule.scheduleId }, {
      jobId: schedule.scheduleId,
      attempts: 3,
      backoff: { type: 'fixed', delay: 100 },
    });

    // Wait until job settles or timeout
    for (let i = 0; i < 30; i++) {
      if (executionLog.length >= 3) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    await new Promise((r) => setTimeout(r, 400));
    await worker.close();
    await queue.close();

    console.log('Execution log:', executionLog);

    const finalSchedule = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule.scheduleId } });
    console.log(`Final DB status: ${finalSchedule.status}, failureReason: ${finalSchedule.failureReason}, final version: ${finalSchedule.version}`);

    if (executionLog.length !== 3) {
      throw new Error(`Expected exactly 3 attempts, but got ${executionLog.length}`);
    }
    if (finalSchedule.status !== EmailStatus.FAILED) {
      throw new Error(`Expected final status to be FAILED, got ${finalSchedule.status}`);
    }
    console.log('✅ Task 1 Verified: Exactly 3 attempts executed with correct terminal DB FAILED transition.');

    // TASK 2: Independent Concurrent Hourly Limit Test
    console.log('\n--- Task 2: Independent Concurrent Hourly Limit Test (hourlyLimit=2, minIntervalMs=0) ---');
    const rateLimiter = new RateLimiterService(redisClient);
    const freshSender = `fresh-hourly-sender-${Date.now()}@reachinbox.local`;
    const hourlyLimit = 2;
    const minIntervalMs = 0;

    // Launch 6 concurrent requests simultaneously
    const requests = Array.from({ length: 6 }, (_, i) =>
      rateLimiter.checkAndAcquire(freshSender, `job-concurrent-${i}`, hourlyLimit, minIntervalMs)
    );

    const results = await Promise.all(requests);
    const allowed = results.filter((r) => r.allowed);
    const rejected = results.filter((r) => !r.allowed);

    console.log(`Total concurrent requests: 6`);
    console.log(`Accepted count: ${allowed.length} (expected: 2)`);
    console.log(`Rejected count: ${rejected.length} (expected: 4)`);
    console.log(`Rejection reasons:`, rejected.map((r) => r.reason));

    const key = `ratelimit:sender:${freshSender}`;
    const zcard = await redisClient.zcard(key);
    console.log(`Redis ZCARD: ${zcard} (expected: 2)`);

    if (allowed.length !== 2) {
      throw new Error(`Expected exactly 2 allowed, got ${allowed.length}`);
    }
    if (rejected.length !== 4 || rejected.some((r) => r.reason !== 'HOURLY_LIMIT_EXCEEDED')) {
      throw new Error(`Expected 4 rejected with HOURLY_LIMIT_EXCEEDED, got: ${JSON.stringify(rejected)}`);
    }
    if (zcard !== 2) {
      throw new Error(`Expected Redis ZCARD to be 2, got ${zcard}`);
    }

    console.log('✅ Task 2 Verified: Exactly 2 slots accepted, 4 rejected with HOURLY_LIMIT_EXCEEDED, ZCARD is 2.');

    console.log('\n=== BOTH VERIFICATION TASKS COMPLETED SUCCESSFULLY ===');
    process.exit(0);
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

runTasks().catch((err) => {
  console.error('\n❌ Verification Failed:', err);
  process.exit(1);
});
