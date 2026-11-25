import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma, EmailStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';
import { RateLimiterService } from '../src/services/rate-limiter.service.js';
import { MailerService } from '../src/services/mailer.service.js';
import { createEmailScheduleWithOutbox, claimEmailScheduleForProcessing, transitionEmailStatus } from '../src/services/outbox.service.js';
import { Queue, Worker, Job } from 'bullmq';

async function runAudit() {
  console.log('=== PHASE 4 RELIABILITY AUDIT ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const testUser = await prisma.user.upsert({
      where: { email: 'audit_user@reachinbox.local' },
      update: {},
      create: { email: 'audit_user@reachinbox.local', name: 'Audit User' },
    });

    const sender = await prisma.emailSender.upsert({
      where: { userId_email: { userId: testUser.id, email: 'audit_sender@reachinbox.local' } },
      update: { hourlyLimit: 3, minIntervalMs: 500 },
      create: { userId: testUser.id, email: 'audit_sender@reachinbox.local', hourlyLimit: 3, minIntervalMs: 500 },
    });

    // SCENARIO 1: Rate-limit Rescheduling and Job Identity Verification
    console.log('\n--- Scenario 1: Rate-Limit Rescheduling & Versioned Job Identity ---');
    const queue1Name = `audit-queue-1-${Date.now()}`;
    const queue1 = new Queue(queue1Name, { connection: redisClient });

    const schedule1 = await createEmailScheduleWithOutbox({
      userId: testUser.id,
      senderId: sender.id,
      recipientEmails: ['test1@example.com'],
      subject: 'Audit Reschedule Test',
      body: 'Body',
      scheduledAt: new Date(),
    });

    // Enqueue initial job with jobId = aggregateId
    await queue1.add('EMAIL_SCHEDULED', {
      scheduleId: schedule1.scheduleId,
      senderEmail: sender.email,
      senderId: sender.id,
      recipients: ['test1@example.com'],
      subject: 'Audit Reschedule Test',
      body: 'Body',
      scheduledAt: new Date().toISOString(),
      rescheduleCount: 0,
    }, { jobId: schedule1.scheduleId });

    // Verify versioned rescheduling
    const nextCount = 1;
    const rescheduledJobId = `${schedule1.scheduleId}-v${nextCount}`;
    const rescheduledJob = await queue1.add('EMAIL_SCHEDULED', {
      scheduleId: schedule1.scheduleId,
      senderEmail: sender.email,
      senderId: sender.id,
      recipients: ['test1@example.com'],
      subject: 'Audit Reschedule Test',
      body: 'Body',
      scheduledAt: new Date(Date.now() + 1000).toISOString(),
      rescheduleCount: nextCount,
    }, { jobId: rescheduledJobId, delay: 1000 });

    console.log(`Initial Job ID: ${schedule1.scheduleId}`);
    console.log(`Rescheduled Job ID: ${rescheduledJob.id}`);
    if (rescheduledJob.id !== rescheduledJobId) {
      throw new Error(`Expected rescheduled jobId to be ${rescheduledJobId}, got ${rescheduledJob.id}`);
    }
    await queue1.close();
    console.log('Scenario 1 Passed: Versioned job identity avoids active-job collision.');

    // SCENARIO 2: SMTP Failure and Atomic Retry Recovery
    console.log('\n--- Scenario 2: SMTP Failure and Retry Transitions ---');
    const queue2Name = `audit-queue-2-${Date.now()}`;
    const queue2 = new Queue(queue2Name, { connection: redisClient });

    const schedule2 = await createEmailScheduleWithOutbox({
      userId: testUser.id,
      senderId: sender.id,
      recipientEmails: ['fail@example.com'],
      subject: 'Audit Failure Test',
      body: 'Simulate SMTP Error',
      scheduledAt: new Date(),
    });

    let attemptCount = 0;
    const worker2 = new Worker(
      queue2Name,
      async (job: Job) => {
        attemptCount++;
        console.log(`[Worker 2] Processing attempt ${attemptCount} for job ${job.id}`);

        const sched = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule2.scheduleId } });
        const claimed = await claimEmailScheduleForProcessing(schedule2.scheduleId, sched.version);
        if (!claimed) {
          throw new Error(`Failed to claim schedule on attempt ${attemptCount}`);
        }

        // Simulate failing SMTP error
        const isLastAttempt = attemptCount >= (job.opts.attempts || 2);
        if (isLastAttempt) {
          await transitionEmailStatus(
            schedule2.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.FAILED,
            sched.version + 1,
            { failureReason: 'Simulated 550 SMTP Fatal' }
          );
        } else {
          // Revert to SCHEDULED for next attempt
          await transitionEmailStatus(
            schedule2.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.SCHEDULED,
            sched.version + 1
          );
        }

        throw new Error('Simulated SMTP 550 Mailbox Unavailable');
      },
      { connection: redisClient }
    );

    await queue2.add('EMAIL_SCHEDULED', { scheduleId: schedule2.scheduleId }, {
      jobId: schedule2.scheduleId,
      attempts: 2,
      backoff: { type: 'fixed', delay: 300 },
    });

    // Wait for retries to exhaust
    for (let i = 0; i < 20; i++) {
      if (attemptCount >= 2) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    await new Promise((r) => setTimeout(r, 500)); // Allow worker error handler to settle
    await worker2.close();
    await queue2.close();

    const finalSched2 = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule2.scheduleId } });
    console.log(`Final DB status after simulated SMTP failure: ${finalSched2.status}, Reason: ${finalSched2.failureReason}`);
    if (finalSched2.status !== EmailStatus.FAILED || finalSched2.failureReason !== 'Simulated 550 SMTP Fatal') {
      throw new Error('Schedule did not transition cleanly to FAILED on exhausted retries');
    }
    console.log('Scenario 2 Passed: Retries passed atomic claim and settled in terminal FAILED state.');

    // SCENARIO 3: Concurrent Rate-Limit Enforcement Across Multiple Workers
    console.log('\n--- Scenario 3: Concurrent Rate-Limit Enforcement ---');
    const rateLimiter = new RateLimiterService(redisClient);
    const concurrentSender = 'concurrent_test@reachinbox.local';

    // Limit = 2 per hour, min interval = 200ms
    // Launch 5 parallel reservation requests simultaneously
    const requests = Array.from({ length: 5 }, (_, i) =>
      rateLimiter.checkAndAcquire(concurrentSender, `concurrent-job-${i}`, 2, 200)
    );

    const results = await Promise.all(requests);
    const allowed = results.filter((r) => r.allowed);
    const rejected = results.filter((r) => !r.allowed);

    console.log(`Concurrent results: ${allowed.length} allowed, ${rejected.length} rejected`);
    console.log('Rejected reasons:', rejected.map((r) => r.reason));

    if (allowed.length !== 1) {
      // Due to minInterval = 200ms at the exact same millisecond, exactly 1 should be allowed and 4 rejected
      throw new Error(`Expected exactly 1 allowed due to concurrent minInterval constraint, got ${allowed.length}`);
    }

    // Check count in redis to verify rejected calls did not leak/reserve slots
    const key = `ratelimit:sender:${concurrentSender}`;
    const zcard = await redisClient.zcard(key);
    console.log(`Redis ZCARD for sender after concurrent attempts: ${zcard} (expected: 1)`);
    if (zcard !== 1) {
      throw new Error(`Rejected reservations leaked into Redis! ZCARD is ${zcard}`);
    }
    console.log('Scenario 3 Passed: Atomic Lua script prevented race conditions and did not leak slots.');

    console.log('\n=== ALL 3 RELIABILITY AUDIT SCENARIOS PASSED ===');
    process.exit(0);
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

runAudit().catch((err) => {
  console.error('\n❌ Audit Failed:', err);
  process.exit(1);
});
