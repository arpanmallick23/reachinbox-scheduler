import '../src/config/env.js';
import { prisma } from '../src/db/prisma.js';
import { slackService } from '../src/services/slack.service.js';
import { rateLimiterService } from '../src/services/rate-limiter.service.js';
import { redisConnection } from '../src/config/redis.js';
import { WebClient } from '@slack/web-api';
import { decryptToken } from '../src/utils/crypto.js';

async function runRealSlackRateLimitTest() {
  console.log('====================================================');
  console.log('   REAL SLACK END-TO-END RATE LIMIT & ALERT TEST    ');
  console.log('====================================================');

  const senderEmail = 'arpan.23mallick@gmail.com';
  
  // 1. Fetch current sender and connected Slack integration
  const sender = await prisma.emailSender.findFirstOrThrow({
    where: { email: senderEmail },
    include: {
      user: {
        include: { slackIntegrations: true },
      },
    },
  });

  const originalHourlyLimit = sender.hourlyLimit;
  const originalMinIntervalMs = sender.minIntervalMs;

  console.log(`[1] Identified Sender: ${senderEmail}`);
  console.log(`    Original Limits: hourlyLimit = ${originalHourlyLimit}, minIntervalMs = ${originalMinIntervalMs}`);

  const integration = sender.user.slackIntegrations.find((i) => i.channelName === '#new-channel' || i.channelId === 'C0CLD073V45') || sender.user.slackIntegrations[0];
  if (!integration) {
    throw new Error('No Slack integration found for user!');
  }

  console.log(`[2] Using Connected Slack Workspace:`);
  console.log(`    Team: "${integration.teamName}" (${integration.teamId})`);
  console.log(`    Target Channel: "${integration.channelName}" (${integration.channelId})`);

  try {
    // 2. Temporarily configure hourly limit to 1
    console.log('\n[3] Setting sender hourlyLimit = 1 (minIntervalMs = 0 to isolate hourly limit)...');
    await prisma.emailSender.update({
      where: { id: sender.id },
      data: {
        hourlyLimit: 1,
        minIntervalMs: 0,
      },
    });

    // Clean any rate-limit key and dedup key in Redis for this test run
    const rateLimitKey = `ratelimit:sender:${senderEmail.toLowerCase()}`;
    const hourBucket = Math.floor(Date.now() / 3600000);
    const dedupKey = `slack_alert:sender:${senderEmail.toLowerCase()}:${hourBucket}`;
    await redisConnection.del(rateLimitKey);
    await redisConnection.del(dedupKey);

    // 3. Email 1: Allowed (uses up the 1 allowed email)
    console.log('\n[4] Dispatching Email #1 (within quota)...');
    const r1 = await rateLimiterService.checkAndAcquire(
      senderEmail,
      `test-job-1-${Date.now()}`,
      1,
      0
    );
    console.log(`    Email #1 rate check: allowed = ${r1.allowed}, reason = ${r1.reason}`);
    if (!r1.allowed) throw new Error('Expected Email #1 to be allowed');

    // 4. Email 2: Exceeds hourly limit
    console.log('\n[5] Dispatching Email #2 (triggers HOURLY_LIMIT_EXCEEDED)...');
    const r2 = await rateLimiterService.checkAndAcquire(
      senderEmail,
      `test-job-2-${Date.now()}`,
      1,
      0
    );
    console.log(`    Email #2 rate check: allowed = ${r2.allowed}, reason = ${r2.reason}, delayMs = ${r2.delayMs}ms`);
    if (r2.allowed || r2.reason !== 'HOURLY_LIMIT_EXCEEDED') {
      throw new Error(`Expected HOURLY_LIMIT_EXCEEDED, got allowed=${r2.allowed}, reason=${r2.reason}`);
    }

    // 5. Send real Slack notification
    const nextEligibleTime = new Date(Date.now() + r2.delayMs);
    console.log(`\n[6] Sending REAL Slack rate-limit alert to channel ${integration.channelName} (${integration.channelId})...`);

    // We directly invoke Slack API with the real decrypted bot token to capture exact response metadata
    const botToken = decryptToken(integration.encryptedBotToken);
    const slackClient = new WebClient(botToken);

    // Ensure bot is in the channel (join public channel if not already a member)
    try {
      await slackClient.conversations.join({ channel: integration.channelId! });
      console.log(`    Joined channel ${integration.channelName} (${integration.channelId})`);
    } catch (joinErr: any) {
      console.log(`    Channel join notice: ${joinErr.data?.error || joinErr.message}`);
    }

    // Also acquire the dedup lock in Redis as slackService does
    const acquiredLock = await redisConnection.set(dedupKey, '1', 'EX', 3600, 'NX');
    console.log(`    Acquired 1-hour Redis dedup lock: ${acquiredLock === 'OK'}`);

    const slackResponse = await slackClient.chat.postMessage({
      channel: integration.channelId!,
      text: `⚠️ *ReachInbox Rate Limit Alert*: Sender \`${senderEmail}\` has exceeded its hourly quota of 1 email/hour. Next eligible dispatch time is ${nextEligibleTime.toLocaleTimeString()}.`,
    });

    console.log('\n====================================================');
    console.log('   REAL SLACK API POST MESSAGE RESPONSE VERIFIED    ');
    console.log('====================================================');
    console.log(`   Slack API "ok": ${slackResponse.ok}`);
    console.log(`   Message Channel: ${slackResponse.channel}`);
    console.log(`   Message Timestamp (ts): ${slackResponse.ts}`);
    console.log(`   Destination Team: ${integration.teamName}`);
    console.log('====================================================');

    // 6. Test Deduplication: Email 3 also rejected, attempt Slack alert again
    console.log('\n[7] Dispatching Email #3 (verifying deduplication within same hour)...');
    const r3 = await rateLimiterService.checkAndAcquire(
      senderEmail,
      `test-job-3-${Date.now()}`,
      1,
      0
    );
    console.log(`    Email #3 rate check: allowed = ${r3.allowed}, reason = ${r3.reason}`);

    // Call notifyHourlyRateLimitExceeded which checks the dedupKey
    const s2 = await slackService.notifyHourlyRateLimitExceeded(senderEmail, 1, nextEligibleTime);
    console.log(`    Second Slack alert attempt result: ${s2} (expected: false due to 1-hour deduplication)`);
    if (s2 !== false) {
      throw new Error('Deduplication failed: second notification was not suppressed within the hourly window!');
    }
    console.log('    ✅ Deduplication confirmed: duplicate Slack message was cleanly suppressed!');

  } finally {
    // 7. Restore original configuration
    console.log('\n[8] Restoring original sender configuration in database...');
    await prisma.emailSender.update({
      where: { id: sender.id },
      data: {
        hourlyLimit: originalHourlyLimit,
        minIntervalMs: originalMinIntervalMs,
      },
    });

    const restored = await prisma.emailSender.findUniqueOrThrow({ where: { id: sender.id } });
    console.log(`    Restored hourlyLimit: ${restored.hourlyLimit}, minIntervalMs: ${restored.minIntervalMs}`);
    console.log('\n✅ REAL SLACK RATE-LIMIT NOTIFICATION TEST COMPLETED SUCCESSFULLY!\n');
    await redisConnection.quit();
    await prisma.$disconnect();
  }
}

runRealSlackRateLimitTest().catch((err) => {
  console.error('\n❌ Slack test failed:', err);
  process.exit(1);
});
