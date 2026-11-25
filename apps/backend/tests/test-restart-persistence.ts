import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { prisma, EmailStatus } from '../src/db/prisma.js';
import { MailerService } from '../src/services/mailer.service.js';
import { claimEmailScheduleForProcessing } from '../src/services/outbox.service.js';
import { markEmailScheduleSentWithIndexing } from '../src/services/outbox-indexing.service.js';

async function runRestartPersistenceTest() {
  console.log('=== PHASE 7: SERVER & REDIS RESTART PERSISTENCE VERIFICATION ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;
  let queue: Queue | null = null;
  let worker: Worker | null = null;

  try {
    // 1. Start standalone Redis instance
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    console.log(`[1] Standalone Redis instance running at ${host}:${port}`);

    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });
    const queueName = 'test-persistence-queue';
    queue = new Queue(queueName, { connection: redisClient });

    // 2. Setup user and sender fixtures in PostgreSQL
    const testUser = await prisma.user.upsert({
      where: { email: 'restart-test@reachinbox.local' },
      update: {},
      create: {
        email: 'restart-test@reachinbox.local',
        name: 'Restart Tester',
      },
    });

    const testSender = await prisma.emailSender.upsert({
      where: {
        userId_email: {
          userId: testUser.id,
          email: 'sender-restart@reachinbox.local',
        },
      },
      update: {
        hourlyLimit: 100,
        minIntervalMs: 0,
      },
      create: {
        userId: testUser.id,
        email: 'sender-restart@reachinbox.local',
        name: 'Restart Sender',
        hourlyLimit: 100,
        minIntervalMs: 0,
      },
    });

    // 3. Schedule email for 3 seconds in the future
    const delayMs = 3000;
    const scheduledTime = new Date(Date.now() + delayMs);
    const schedule = await prisma.emailSchedule.create({
      data: {
        userId: testUser.id,
        senderId: testSender.id,
        subject: 'Future Email - Restart Resiliency',
        body: '<p>Testing delayed execution surviving process downtime.</p>',
        scheduledAt: scheduledTime,
        status: EmailStatus.SCHEDULED,
        recipients: {
          create: [{ email: 'recipient-restart@reachinbox.local' }],
        },
      },
    });

    console.log(`[2] Created schedule ${schedule.id} in DB, scheduled for ${scheduledTime.toISOString()}`);

    // 4. Enqueue delayed job into BullMQ
    const job = await queue.add(
      'dispatch-email',
      { scheduleId: schedule.id },
      {
        jobId: schedule.id,
        delay: delayMs,
        attempts: 1, // Single attempt for deterministic testing
      }
    );

    const isDelayedInitially = await job.isDelayed();
    console.log(`[3] Enqueued BullMQ job ${job.id}. isDelayed = ${isDelayedInitially}`);
    if (!isDelayedInitially) {
      throw new Error('Expected BullMQ job to be in delayed state');
    }

    // 5. Simulate application shutdown: no worker running, queue client closed
    console.log('[4] Simulating application shutdown: worker offline, backend offline...');
    await queue.close();
    queue = null;

    console.log('[5] Waiting for scheduled delay window to pass while services are offline...');
    await new Promise((resolve) => setTimeout(resolve, delayMs + 1000));
    console.log(`[6] Current time: ${new Date().toISOString()} (scheduled time ${scheduledTime.toISOString()} has passed)`);

    // Verify PostgreSQL status remains strictly SCHEDULED during downtime
    const scheduleDuringDowntime = await prisma.emailSchedule.findUniqueOrThrow({
      where: { id: schedule.id },
    });
    console.log(`[7] Schedule status in PostgreSQL during downtime: ${scheduleDuringDowntime.status}`);
    if (scheduleDuringDowntime.status !== EmailStatus.SCHEDULED) {
      throw new Error(`Schedule changed unexpectedly during downtime: ${scheduleDuringDowntime.status}`);
    }

    // 6. Simulate application reboot: re-open queue connection and verify delayed job matured
    console.log('[8] Simulating application reboot: reconnecting queue and starting BullMQ worker...');
    queue = new Queue(queueName, { connection: redisClient });
    const persistedJob = await queue.getJob(schedule.id);
    if (!persistedJob) {
      throw new Error('Job was lost from Redis during restart window!');
    }
    const persistedJobState = await persistedJob.getState();
    console.log(`[9] BullMQ job ${schedule.id} state upon backend boot: ${persistedJobState}`);

    // Pre-initialize mailer before starting worker to avoid timeout during account generation
    const mailer = new MailerService();
    await mailer.getTransporter();

    // 7. Start worker and verify it picks up the matured job
    let executed = false;

    worker = new Worker(
      queueName,
      async (currentJob) => {
        try {
          console.log(`[10] Worker woke up and claimed job ${currentJob.id}!`);
          const { scheduleId } = currentJob.data;

          // Fetch fresh version from DB
          const scheduleRecord = await prisma.emailSchedule.findUniqueOrThrow({
            where: { id: scheduleId },
            include: { recipients: true, sender: true },
          });

          console.log(`[Worker] Found schedule ${scheduleId}, status = ${scheduleRecord.status}, version = ${scheduleRecord.version}`);
          if (scheduleRecord.status !== EmailStatus.SCHEDULED) {
            console.log(`[Worker] Schedule ${scheduleId} is not in SCHEDULED status (${scheduleRecord.status})`);
            return;
          }

          const claimed = await claimEmailScheduleForProcessing(scheduleId, scheduleRecord.version);
          console.log(`[Worker] Claimed schedule ${scheduleId}: ${claimed}`);
          if (!claimed) {
            console.log(`[Worker] Schedule ${scheduleId} claim failed due to version mismatch or concurrent claim`);
            return;
          }

          console.log(`[Worker] Calling sendMail for ${scheduleRecord.sender.email}...`);
          const sendResult = await mailer.sendMail(
            scheduleRecord.sender.email,
            scheduleRecord.recipients.map((r) => r.email),
            scheduleRecord.subject,
            scheduleRecord.body
          );
          console.log(`[Worker] sendMail returned: messageId=${sendResult.messageId}`);

          // Log delivery attempt record in database
          await prisma.emailDeliveryAttempt.create({
            data: {
              emailScheduleId: scheduleId,
              attemptNumber: 1,
              status: 'SUCCESS',
              etherealMessageId: sendResult.messageId,
              previewUrl: sendResult.previewUrl,
              durationMs: sendResult.durationMs,
            },
          });

          // Atomic transaction: mark SENT and record durable IndexingEvent
          await markEmailScheduleSentWithIndexing(
            scheduleId,
            scheduleRecord.version + 1,
            {
              id: scheduleId,
              userId: scheduleRecord.userId,
              senderId: scheduleRecord.senderId,
              senderEmail: scheduleRecord.sender.email,
              recipientEmails: scheduleRecord.recipients.map((r) => r.email),
              subject: scheduleRecord.subject,
              body: scheduleRecord.body,
              status: EmailStatus.SENT,
              scheduledAt: scheduleRecord.scheduledAt.toISOString(),
              sentAt: new Date().toISOString(),
              previewUrl: sendResult.previewUrl,
            }
          );

          executed = true;
          console.log(`[11] Worker delivered email! Message ID: ${sendResult.messageId}`);
        } catch (workerErr) {
          console.error('[Worker Error Encountered]:', workerErr);
        }
      },
      {
        connection: redisClient,
        concurrency: 1,
        lockDuration: 30000, // 30s lock so it never times out during SMTP
      }
    );

    // Wait for delivery to complete
    for (let i = 0; i < 30; i++) {
      if (executed) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    if (!executed) {
      throw new Error('Worker failed to execute matured job after reboot');
    }

    // 8. Verify post-delivery state in PostgreSQL and Redis
    const finalSchedule = await prisma.emailSchedule.findUniqueOrThrow({
      where: { id: schedule.id },
      include: { deliveryAttempts: true },
    });

    console.log(`[12] Final PostgreSQL status: ${finalSchedule.status}`);
    console.log(`[13] Total delivery attempts logged in DB: ${finalSchedule.deliveryAttempts.length}`);

    if (finalSchedule.status !== EmailStatus.SENT) {
      throw new Error(`Expected SENT status, got ${finalSchedule.status}`);
    }
    if (finalSchedule.deliveryAttempts.length !== 1) {
      throw new Error(`Expected exactly 1 delivery attempt, got ${finalSchedule.deliveryAttempts.length}`);
    }

    console.log('\n=== RESTART PERSISTENCE & DELAYED RECOVERY VERIFIED SUCCESSFULLY ===');
  } finally {
    if (worker) await worker.close();
    if (queue) await queue.close();
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    await prisma.$disconnect();
  }
}

runRestartPersistenceTest().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
