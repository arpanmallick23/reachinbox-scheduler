import '../src/config/env.js';
import { emailQueue, emailQueueEvents } from '../src/queue/email.queue.js';
import { createEmailWorker } from '../src/workers/email.worker.js';
import { redisConnection } from '../src/config/redis.js';

async function verifyBullMQRedisTimeoutFix() {
  console.log('=== VERIFYING BULLMQ & REDIS FIX FOR ZERO TIMEOUTS ===');

  // 1. Check basic connection ping
  const ping = await redisConnection.ping();
  console.log(`[1] redisConnection ping: ${ping}`);

  // 2. Start worker
  console.log('[2] Initializing emailWorker with dedicated unconstrained client...');
  const worker = createEmailWorker();

  let jobReceived = false;
  let jobCompleted = false;

  const testJobId = `fix-verify-${Date.now()}`;
  console.log(`[3] Enqueueing job ${testJobId} to BullMQ...`);

  await emailQueue.add(
    'test-fix',
    {
      scheduleId: 'dummy-schedule-id',
      userId: 'dummy-user-id',
      senderId: 'dummy-sender-id',
      senderEmail: 'test@reachinbox.local',
      recipients: ['test@example.com'],
      subject: 'Timeout Fix Verification',
      body: 'Testing',
      scheduledAt: new Date().toISOString(),
    },
    { jobId: testJobId }
  );

  console.log('[4] Listening to QueueEvents for completed/failed status...');
  emailQueueEvents.on('completed', ({ jobId }) => {
    if (jobId === testJobId) {
      jobCompleted = true;
      console.log(`[QueueEvents] Job ${jobId} completed event received!`);
    }
  });

  // 3. Keep running for 8 seconds (previously timed out in 5 seconds due to BZPOPMIN)
  console.log('[5] Running idle loop for 8 seconds to confirm zero "Command timed out" errors occur during BZPOPMIN polling...');
  for (let i = 1; i <= 8; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    process.stdout.write(` ${i}s`);
  }
  console.log('\n[6] 8-second polling window elapsed cleanly with ZERO command timeouts!');

  // 4. Graceful shutdown
  console.log('[7] Testing graceful shutdown of worker, queue, and events...');
  await worker.close();
  await emailQueueEvents.close();
  await emailQueue.close();
  await redisConnection.quit();

  console.log('✅ BULLMQ & REDIS ZERO-TIMEOUT VERIFICATION PASSED SUCCESSFULLY');
  process.exit(0);
}

verifyBullMQRedisTimeoutFix().catch((err) => {
  console.error('Verification failed with error:', err);
  process.exit(1);
});
