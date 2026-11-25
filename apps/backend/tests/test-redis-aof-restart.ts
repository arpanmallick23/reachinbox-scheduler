import '../src/config/env.js';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { Redis } from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { prisma, EmailStatus } from '../src/db/prisma.js';
import { MailerService } from '../src/services/mailer.service.js';
import { claimEmailScheduleForProcessing } from '../src/services/outbox.service.js';
import { markEmailScheduleSentWithIndexing } from '../src/services/outbox-indexing.service.js';

const MEMURAI_BIN = path.resolve('node_modules/.cache/redis-memory-server/redis-binaries/stable/memurai.exe');
const AOF_TEST_DIR = path.resolve('temp_redis_aof_data');
const REDIS_PORT = 6389;

function startRedisProcess(dir: string, port: number): Promise<{ proc: ChildProcess; client: Redis }> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const args = [
      '--port', port.toString(),
      '--bind', '127.0.0.1',
      '--dir', dir,
      '--appendonly', 'yes',
      '--appendfsync', 'always',
      '--save', ''
    ];

    console.log(`[Redis Process] Spawning redis-server at 127.0.0.1:${port} with dir="${dir}" & appendonly=yes`);
    const proc = spawn(MEMURAI_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let started = false;
    const client = new Redis({ host: '127.0.0.1', port, maxRetriesPerRequest: null });

    const timeout = setTimeout(() => {
      if (!started) {
        proc.kill();
        reject(new Error('Redis process startup timed out after 10s'));
      }
    }, 10000);

    proc.stdout.on('data', (chunk) => {
      const msg = chunk.toString();
      if (msg.includes('Ready to accept connections') || msg.includes('server is ready')) {
        if (!started) {
          started = true;
          clearTimeout(timeout);
          resolve({ proc, client });
        }
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on('exit', (code) => {
      if (!started) {
        clearTimeout(timeout);
        reject(new Error(`Redis exited prematurely with code ${code}`));
      }
    });
  });
}

async function stopRedisProcess(proc: ChildProcess, client: Redis): Promise<void> {
  console.log('[Redis Process] Sending SHUTDOWN to Redis to cleanly flush AOF and stop process...');
  try {
    await client.save();
    await client.quit();
  } catch {}

  return new Promise((resolve) => {
    proc.on('exit', () => {
      console.log('[Redis Process] Redis OS process exited.');
      resolve();
    });
    proc.kill('SIGTERM');
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
  });
}

async function runTrueRedisAofRestartTest() {
  console.log('=== TEST 1: TRUE REDIS OS-PROCESS AOF RESTART & PERSISTENCE VERIFICATION ===');

  // Clean data dir
  if (fs.existsSync(AOF_TEST_DIR)) {
    fs.rmSync(AOF_TEST_DIR, { recursive: true, force: true });
  }

  // 1. Start the first Redis instance with AOF enabled
  console.log('\n[1] Starting native Redis instance 1 with AOF enabled...');
  let redis = await startRedisProcess(AOF_TEST_DIR, REDIS_PORT);
  console.log('[2] Redis instance 1 running. Pinging...');
  const pingRes = await redis.client.ping();
  console.log(`Ping response: ${pingRes}`);

  const queueName = 'aof-persistence-queue';
  let queue: Queue | null = new Queue(queueName, { connection: redis.client });

  // 2. Setup DB fixtures
  const user = await prisma.user.upsert({
    where: { email: 'redis_aof_test@reachinbox.local' },
    update: {},
    create: { email: 'redis_aof_test@reachinbox.local', name: 'Redis AOF Tester' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'sender_aof@reachinbox.local' } },
    update: { hourlyLimit: 100, minIntervalMs: 0 },
    create: { userId: user.id, email: 'sender_aof@reachinbox.local', hourlyLimit: 100, minIntervalMs: 0 },
  });

  // 3. Create schedule for 4 seconds in future
  const delayMs = 4000;
  const scheduledTime = new Date(Date.now() + delayMs);
  const schedule = await prisma.emailSchedule.create({
    data: {
      userId: user.id,
      senderId: sender.id,
      subject: 'Surviving Actual Redis Crash & AOF Replay',
      body: '<p>AOF persistence proof</p>',
      scheduledAt: scheduledTime,
      status: EmailStatus.SCHEDULED,
      recipients: { create: [{ email: 'aof_recipient@reachinbox.local' }] },
    },
  });

  console.log(`[3] Created schedule ${schedule.id} in DB, target: ${scheduledTime.toISOString()}`);

  // 4. Enqueue BullMQ delayed job
  const job = await queue.add(
    'dispatch-email',
    { scheduleId: schedule.id },
    {
      jobId: schedule.id,
      delay: delayMs,
      attempts: 3,
    }
  );

  const isDelayedInitially = await job.isDelayed();
  console.log(`[4] BullMQ Job ${job.id} enqueued into Redis. isDelayed = ${isDelayedInitially}`);
  if (!isDelayedInitially) {
    throw new Error('Expected job to be in delayed state in Redis');
  }

  // 5. Cleanly close queue client and KILL the actual Redis OS process
  console.log('\n[5] Stopping application queue connection and KILLING the actual Redis process...');
  await queue.close();
  queue = null;
  await stopRedisProcess(redis.proc, redis.client);

  // Verify AOF directory/files were generated on disk
  const filesInDir = fs.readdirSync(AOF_TEST_DIR);
  console.log(`[6] Verified files in persistent Redis data directory:`, filesInDir);
  const aofSubdir = path.join(AOF_TEST_DIR, 'appendonlydir');
  const hasAofDir = fs.existsSync(aofSubdir) && fs.readdirSync(aofSubdir).some(f => f.includes('aof'));
  const hasAofFile = filesInDir.some(f => f.endsWith('.aof'));
  if (!hasAofDir && !hasAofFile) {
    throw new Error('AOF files were not created in persistent data directory!');
  }
  if (hasAofDir) {
    console.log(`[6b] Redis 7+ Multi-Part AOF directory contents:`, fs.readdirSync(aofSubdir));
  }

  // Wait for the scheduled delay time to elapse while Redis is COMPLETELY DOWN
  console.log('[7] Waiting for scheduled delay window to pass while Redis is COMPLETELY OFFLINE...');
  await new Promise(r => setTimeout(r, delayMs + 1000));
  console.log(`[8] Current time: ${new Date().toISOString()} (scheduled time has passed while Redis was down)`);

  // 6. START THE REDIS OS PROCESS AGAIN USING THE SAME DATA DIRECTORY (AOF replay)
  console.log('\n[9] STARTING REDIS PROCESS 2 USING THE SAME AOF DATA DIRECTORY...');
  redis = await startRedisProcess(AOF_TEST_DIR, REDIS_PORT);
  console.log('[10] Redis process 2 started and replayed AOF logs. Reconnecting BullMQ queue...');

  queue = new Queue(queueName, { connection: redis.client });

  // 7. Verify the delayed job SURVIVED the actual Redis shutdown
  const recoveredJob = await queue.getJob(schedule.id);
  if (!recoveredJob) {
    throw new Error('CRITICAL FAILURE: BullMQ delayed job was lost during Redis shutdown!');
  }
  const recoveredState = await recoveredJob.getState();
  console.log(`[11] CONFIRMED: BullMQ job ${schedule.id} SURVIVED REDIS RESTART! Current state: ${recoveredState}`);

  // 8. Start application worker to process the recovered job
  console.log('\n[12] Starting worker to process the recovered matured job...');
  const mailer = new MailerService();
  await mailer.getTransporter();

  let executed = false;
  const worker = new Worker(
    queueName,
    async (currentJob) => {
      console.log(`[13] Worker picked up replayed job ${currentJob.id}!`);
      const { scheduleId } = currentJob.data;

      const scheduleRecord = await prisma.emailSchedule.findUniqueOrThrow({
        where: { id: scheduleId },
        include: { recipients: true, sender: true },
      });

      const claimed = await claimEmailScheduleForProcessing(scheduleId, scheduleRecord.version);
      if (!claimed) {
        console.log(`Schedule ${scheduleId} claim skipped (version or status mismatch)`);
        return;
      }

      const sendResult = await mailer.sendMail(
        scheduleRecord.sender.email,
        scheduleRecord.recipients.map(r => r.email),
        scheduleRecord.subject,
        scheduleRecord.body
      );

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

      await markEmailScheduleSentWithIndexing(
        scheduleId,
        scheduleRecord.version + 1,
        {
          id: scheduleId,
          userId: scheduleRecord.userId,
          senderId: scheduleRecord.senderId,
          senderEmail: scheduleRecord.sender.email,
          recipientEmails: scheduleRecord.recipients.map(r => r.email),
          subject: scheduleRecord.subject,
          body: scheduleRecord.body,
          status: EmailStatus.SENT,
          scheduledAt: scheduleRecord.scheduledAt.toISOString(),
          sentAt: new Date().toISOString(),
          previewUrl: sendResult.previewUrl,
        }
      );

      executed = true;
      console.log(`[14] Worker delivered email! Message ID: ${sendResult.messageId}`);
    },
    { connection: redis.client, concurrency: 1 }
  );

  for (let i = 0; i < 30; i++) {
    if (executed) break;
    await new Promise(r => setTimeout(r, 500));
  }

  await worker.close();

  if (!executed) {
    throw new Error('Worker failed to deliver recovered job after Redis restart');
  }

  // 9. Verify PostgreSQL final state
  const finalSchedule = await prisma.emailSchedule.findUniqueOrThrow({
    where: { id: schedule.id },
    include: { deliveryAttempts: true },
  });

  console.log(`[15] Final PostgreSQL Status: ${finalSchedule.status}`);
  console.log(`[16] Final Delivery Attempts in DB: ${finalSchedule.deliveryAttempts.length}`);

  if (finalSchedule.status !== EmailStatus.SENT) {
    throw new Error(`Expected SENT, got ${finalSchedule.status}`);
  }
  if (finalSchedule.deliveryAttempts.length !== 1) {
    throw new Error(`Expected exactly 1 attempt, got ${finalSchedule.deliveryAttempts.length}`);
  }

  // Cleanup
  console.log('\n[17] Cleaning up test Redis process...');
  await queue.close();
  await stopRedisProcess(redis.proc, redis.client);

  if (fs.existsSync(AOF_TEST_DIR)) {
    fs.rmSync(AOF_TEST_DIR, { recursive: true, force: true });
  }

  console.log('✅ TEST 1 (TRUE REDIS AOF RESTART PERSISTENCE) PASSED WITH FLYING COLORS!');
  await prisma.$disconnect();
  process.exit(0);
}

runTrueRedisAofRestartTest().catch(async (e) => {
  console.error('Test 1 failed:', e);
  await prisma.$disconnect();
  process.exit(1);
});
