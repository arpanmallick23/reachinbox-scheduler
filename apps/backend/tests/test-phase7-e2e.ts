import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma, EmailStatus, IndexingStatus, DeliveryAttemptStatus } from '../src/db/prisma.js';
import { RateLimiterService } from '../src/services/rate-limiter.service.js';
import { MailerService } from '../src/services/mailer.service.js';
import {
  createEmailScheduleWithOutbox,
  processOutboxBatch,
  claimEmailScheduleForProcessing,
  transitionEmailStatus,
} from '../src/services/outbox.service.js';
import { markEmailScheduleSentWithIndexing } from '../src/services/outbox-indexing.service.js';
import { ElasticsearchService, EmailIndexDocument } from '../src/services/elasticsearch.service.js';
import { SlackService } from '../src/services/slack.service.js';
import { Queue, Worker, Job } from 'bullmq';

async function runPhase7E2EVerification() {
  console.log('================================================================');
  console.log('       PHASE 7: END-TO-END RELIABILITY & EDGE CASE VERIFICATION ');
  console.log('================================================================');

  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const user = await prisma.user.upsert({
      where: { email: 'phase7_e2e@reachinbox.local' },
      update: {},
      create: { email: 'phase7_e2e@reachinbox.local', name: 'Phase 7 Tester' },
    });

    const sender = await prisma.emailSender.upsert({
      where: { userId_email: { userId: user.id, email: 'sender7_e2e@reachinbox.local' } },
      update: { hourlyLimit: 2, minIntervalMs: 500 },
      create: { userId: user.id, email: 'sender7_e2e@reachinbox.local', hourlyLimit: 2, minIntervalMs: 500 },
    });

    console.log(`[Fixture] User ${user.id} and Sender ${sender.id} ready.`);

    // -------------------------------------------------------------------------
    // 1. SERVER RESTART & PERSISTENT SCHEDULING
    // -------------------------------------------------------------------------
    console.log('\n--- 1. Server Restart & Outbox Recovery ---');
    const queueName = `p7-queue-${Date.now()}`;
    const queue = new Queue(queueName, { connection: redisClient });

    // Step 1A: Commit email schedule + outbox event in PostgreSQL
    const schedule1 = await createEmailScheduleWithOutbox({
      userId: user.id,
      senderId: sender.id,
      recipientEmails: ['restart_test@example.com'],
      subject: 'Server Restart Resilience Test',
      body: 'Body',
      scheduledAt: new Date(Date.now() - 5000), // Overdue / ready for immediate pickup
    });

    console.log(`Created schedule ${schedule1.scheduleId} with outbox event in PENDING state.`);

    // Step 1B: Simulate server crash before dispatching to BullMQ
    // Dispatcher was offline. Now restart dispatcher:
    const dispatchedCount = await processOutboxBatch(async (events) => {
      for (const ev of events) {
        await queue.add(ev.eventType, ev.payload, {
          jobId: ev.aggregateId,
        });
      }
    });

    console.log(`Post-restart outbox dispatcher recovered and enqueued ${dispatchedCount} event(s).`);
    if (dispatchedCount === 0) throw new Error('Outbox dispatcher failed to recover pending events!');

    // -------------------------------------------------------------------------
    // 2. DUPLICATE PREVENTION & CONCURRENT WORKERS
    // -------------------------------------------------------------------------
    console.log('\n--- 2. Duplicate Prevention & Concurrent Worker Claims ---');
    // Two competing workers try to claim the exact same schedule simultaneously
    const currentSched1 = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: schedule1.scheduleId } });

    const [claimA, claimB] = await Promise.all([
      claimEmailScheduleForProcessing(schedule1.scheduleId, currentSched1.version),
      claimEmailScheduleForProcessing(schedule1.scheduleId, currentSched1.version),
    ]);

    console.log(`Worker A claim result: ${claimA}, Worker B claim result: ${claimB}`);
    const successfulClaims = [claimA, claimB].filter(Boolean).length;
    if (successfulClaims !== 1) {
      throw new Error(`Expected exactly 1 successful claim, got ${successfulClaims}! Double-send hazard detected.`);
    }
    console.log('✅ Duplicate Prevention Verified: Atomic SQL state gate strictly eliminated concurrent claim race.');

    // -------------------------------------------------------------------------
    // 3. SMTP DELIVERY & ATOMIC INDEXING STAGING
    // -------------------------------------------------------------------------
    console.log('\n--- 3. SMTP Delivery & Atomic Indexing Transaction ---');
    const mailer = new MailerService();
    const mailRes = await mailer.sendMail(
      sender.email,
      ['restart_test@example.com'],
      'Server Restart Resilience Test',
      'Body'
    );
    console.log(`Live SMTP Accepted: Message ID = ${mailRes.messageId}, Preview URL = ${mailRes.previewUrl}`);

    const indexDoc: EmailIndexDocument = {
      id: schedule1.scheduleId,
      userId: user.id,
      senderId: sender.id,
      senderEmail: sender.email,
      recipientEmails: ['restart_test@example.com'],
      subject: 'Server Restart Resilience Test',
      body: 'Body',
      status: EmailStatus.SENT,
      scheduledAt: new Date().toISOString(),
      sentAt: new Date().toISOString(),
      previewUrl: mailRes.previewUrl,
      updatedAt: new Date().toISOString(),
    };

    // Transition schedule to SENT and stage IndexingEvent in ONE atomic PostgreSQL transaction
    await markEmailScheduleSentWithIndexing(
      schedule1.scheduleId,
      currentSched1.version + 1,
      JSON.stringify(indexDoc)
    );

    const [finalSched1, finalIndexEvent1] = await Promise.all([
      prisma.emailSchedule.findUnique({ where: { id: schedule1.scheduleId } }),
      prisma.indexingEvent.findUnique({ where: { scheduleId: schedule1.scheduleId } }),
    ]);

    console.log(`Schedule 1 Status: ${finalSched1?.status}, IndexingEvent Status: ${finalIndexEvent1?.status}`);
    if (finalSched1?.status !== EmailStatus.SENT || finalIndexEvent1?.status !== IndexingStatus.PENDING) {
      throw new Error('Atomic markSentWithIndexing failed to commit both states simultaneously');
    }
    console.log('✅ Atomic Transition Verified: SENT status and durable IndexingEvent staged atomically.');

    // -------------------------------------------------------------------------
    // 4. RATE LIMITING & SLACK DEDUPLICATION
    // -------------------------------------------------------------------------
    console.log('\n--- 4. Rate Limiting (Hourly & Min Interval) & Slack Deduplication ---');
    const rateLimiter = new RateLimiterService(redisClient);
    const slackService = new SlackService(redisClient);

    // Limit = 2 per hour, min interval = 500ms
    const r1 = await rateLimiter.checkAndAcquire(sender.email, 'r-1', 2, 500);
    const r2 = await rateLimiter.checkAndAcquire(sender.email, 'r-2', 2, 500); // Should hit MIN_INTERVAL_VIOLATION
    console.log(`Request 1 (allowed): ${r1.allowed}, Request 2 (min interval violation expected): ${r2.allowed} (${r2.reason})`);
    if (!r1.allowed || r2.allowed || r2.reason !== 'MIN_INTERVAL_VIOLATION') {
      throw new Error('Min interval rate limiting failed');
    }

    // Wait past min interval
    await new Promise((r) => setTimeout(r, 600));
    const r3 = await rateLimiter.checkAndAcquire(sender.email, 'r-3', 2, 500); // 2nd allowed send
    console.log(`Request 3 (allowed after delay): ${r3.allowed}`);
    if (!r3.allowed) throw new Error('Request 3 should have been allowed');

    // Wait past min interval, but now hourly limit is exhausted (2 allowed)
    await new Promise((r) => setTimeout(r, 600));
    const r4 = await rateLimiter.checkAndAcquire(sender.email, 'r-4', 2, 500); // Should hit HOURLY_LIMIT_EXCEEDED
    console.log(`Request 4 (hourly limit exceeded expected): ${r4.allowed} (${r4.reason})`);
    if (r4.allowed || r4.reason !== 'HOURLY_LIMIT_EXCEEDED') {
      throw new Error('Hourly limit exhaustion failed');
    }

    // Test Slack Deduplication: 2 calls for the same hour
    const nextEligible = new Date(Date.now() + r4.delayMs);
    const s1 = await slackService.notifyHourlyRateLimitExceeded(sender.email, 2, nextEligible);
    const s2 = await slackService.notifyHourlyRateLimitExceeded(sender.email, 2, nextEligible);
    console.log(`Slack Notification 1 (acquired): ${s1}, Slack Notification 2 (deduplicated expected: false): ${s2}`);
    if (s2 === true) throw new Error('Slack notification failed to deduplicate in rolling hour window!');
    console.log('✅ Rate Limiting & Slack Deduplication Verified.');

    // -------------------------------------------------------------------------
    // 5. SMTP FATAL REJECTION & RETRY EXHAUSTION
    // -------------------------------------------------------------------------
    console.log('\n--- 5. SMTP Failure & Terminal Retries ---');
    const scheduleFail = await createEmailScheduleWithOutbox({
      userId: user.id,
      senderId: sender.id,
      recipientEmails: ['bad_recipient@nowhere.invalid'],
      subject: 'Fatal SMTP Failure Test',
      body: 'Body',
      scheduledAt: new Date(),
    });

    let attemptsCount = 0;
    const failWorker = new Worker(
      queueName,
      async (job: Job) => {
        if (job.data.scheduleId !== scheduleFail.scheduleId) return;
        attemptsCount++;
        console.log(`[FailWorker] Execution attempt #${attemptsCount}`);

        const sched = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: scheduleFail.scheduleId } });
        const claimed = await claimEmailScheduleForProcessing(scheduleFail.scheduleId, sched.version);
        if (!claimed) return;

        const isTerminal = attemptsCount >= 3;
        if (isTerminal) {
          await transitionEmailStatus(
            scheduleFail.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.FAILED,
            sched.version + 1,
            { failureReason: 'Simulated 550 Relaying Denied' }
          );
        } else {
          await transitionEmailStatus(
            scheduleFail.scheduleId,
            EmailStatus.PROCESSING,
            EmailStatus.SCHEDULED,
            sched.version + 1
          );
        }
        throw new Error('Simulated 550 Relaying Denied');
      },
      { connection: redisClient }
    );

    await queue.add('EMAIL_SCHEDULED', { scheduleId: scheduleFail.scheduleId }, {
      jobId: scheduleFail.scheduleId,
      attempts: 3,
      backoff: { type: 'fixed', delay: 100 },
    });

    for (let i = 0; i < 25; i++) {
      if (attemptsCount >= 3) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    await new Promise((r) => setTimeout(r, 400));
    await failWorker.close();

    const finalFailSched = await prisma.emailSchedule.findUniqueOrThrow({ where: { id: scheduleFail.scheduleId } });
    console.log(`Final Schedule Status: ${finalFailSched.status}, Failure Reason: ${finalFailSched.failureReason}, Total Attempts: ${attemptsCount}`);
    if (finalFailSched.status !== EmailStatus.FAILED || attemptsCount !== 3) {
      throw new Error('Retry exhaustion failed to transition record to terminal FAILED state');
    }
    console.log('✅ Terminal Retry Verification Passed: Exactly 3 attempts executed; settled cleanly in FAILED.');

    // -------------------------------------------------------------------------
    // 6. ELASTICSEARCH OUTAGE, RESTART & RECOVERY
    // -------------------------------------------------------------------------
    console.log('\n--- 6. Elasticsearch Outage & Background Recovery ---');
    const esService = new ElasticsearchService();

    // Event staged in Step 3 is currently PENDING in IndexingEvent
    const pendingEventsBefore = await prisma.indexingEvent.count({
      where: { status: IndexingStatus.PENDING },
    });
    console.log(`Pending indexing events in PostgreSQL awaiting ES recovery: ${pendingEventsBefore}`);
    if (pendingEventsBefore === 0) throw new Error('Expected at least 1 pending indexing event');

    // Simulate Elasticsearch coming back online and successfully accepting documents
    (esService as any).indexEmailSchedule = async () => true;

    const recoveredCount = await esService.processPendingIndexingEvents(50);
    console.log(`Elasticsearch recovery worker processed and indexed: ${recoveredCount} event(s)`);

    const finalIndexCheck = await prisma.indexingEvent.findUnique({
      where: { scheduleId: schedule1.scheduleId },
    });
    console.log(`Recovered Event Status: ${finalIndexCheck?.status}, CompletedAt: ${finalIndexCheck?.completedAt}`);
    if (finalIndexCheck?.status !== IndexingStatus.COMPLETED) {
      throw new Error('Pending event was not marked COMPLETED upon Elasticsearch recovery!');
    }
    console.log('✅ Elasticsearch Recovery Passed: Persistent queue recovered and indexed all staged documents.');

    await queue.close();
    console.log('\n================================================================');
    console.log('     🎉 ALL PHASE 7 RELIABILITY & EDGE-CASE AUDITS PASSED!      ');
    console.log('================================================================');
    process.exit(0);
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

runPhase7E2EVerification().catch((err) => {
  console.error('\n❌ Phase 7 Verification Failed:', err);
  process.exit(1);
});
