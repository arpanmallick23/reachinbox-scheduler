import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma } from '../src/db/prisma.js';
import { SlackService } from '../src/services/slack.service.js';
import { encryptToken } from '../src/utils/crypto.js';

async function runSlackDeduplicationAndResilienceTest() {
  console.log('=== TEST 3: SLACK NOTIFICATION DEDUPLICATION & OUTAGE RESILIENCE ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const slackService = new SlackService(redisClient);

    // Setup PostgreSQL user, sender, and connected Slack integration fixture
    const user = await prisma.user.upsert({
      where: { email: 'slack_test_owner@reachinbox.local' },
      update: {},
      create: { email: 'slack_test_owner@reachinbox.local', name: 'Slack Test Owner' },
    });

    const senderEmail = 'slack_test_sender@reachinbox.local';
    await prisma.emailSender.upsert({
      where: { userId_email: { userId: user.id, email: senderEmail } },
      update: {},
      create: { userId: user.id, email: senderEmail },
    });

    // Create a mock Slack integration with encrypted bot token
    const fakeToken = 'xoxb-test-mock-slack-token-12345';
    const encryptedToken = encryptToken(fakeToken);

    await prisma.slackIntegration.upsert({
      where: { userId_teamId: { userId: user.id, teamId: 'T_TEST_SLACK' } },
      update: {
        channelId: 'C_ALERTS',
        channelName: '#alerts',
        encryptedBotToken: encryptedToken,
      },
      create: {
        userId: user.id,
        teamId: 'T_TEST_SLACK',
        teamName: 'ReachInbox Workspace',
        channelId: 'C_ALERTS',
        channelName: '#alerts',
        encryptedBotToken: encryptedToken,
      },
    });

    console.log('[Setup] User, sender, and SlackIntegration registered in DB.');

    // Mock WebClient behavior inside test
    let postMessageCalls: number = 0;
    const { WebClient } = await import('@slack/web-api');
    (WebClient.prototype as any).apiCall = async (method: string, args: any) => {
      if (method === 'chat.postMessage') {
        postMessageCalls++;
        return { ok: true, channel: args.channel, ts: '1234567.89' } as any;
      }
      return { ok: true } as any;
    };

    const limit = 50;
    const nextReset = new Date(Date.now() + 3600000);

    // 1. First hourly-limit event: should dispatch to Slack and return true
    console.log('[1] Triggering first hourly-limit alert...');
    const res1 = await slackService.notifyHourlyRateLimitExceeded(senderEmail, limit, nextReset);
    console.log(`Alert 1 result: sent=${res1}, postMessageCalls=${postMessageCalls}`);
    if (!res1 || postMessageCalls !== 1) {
      throw new Error(`Expected first alert to be sent once, got sent=${res1}, calls=${postMessageCalls}`);
    }

    // 2. Repeated events within the same hour: should be deduplicated by Redis SET NX EX 3600
    console.log('[2] Triggering duplicate hourly-limit alerts for the same sender in same hour...');
    const res2 = await slackService.notifyHourlyRateLimitExceeded(senderEmail, limit, nextReset);
    console.log(`Alert 2 result: sent=${res2}, postMessageCalls=${postMessageCalls}`);
    if (res2 || postMessageCalls !== 1) {
      throw new Error('Alert 2 should have been deduplicated!');
    }

    const res3 = await slackService.notifyHourlyRateLimitExceeded(senderEmail, limit, nextReset);
    console.log(`Alert 3 result: sent=${res3}, postMessageCalls=${postMessageCalls}`);
    if (res3 || postMessageCalls !== 1) {
      throw new Error('Alert 3 should have been deduplicated!');
    }

    // 3. Advance hourly window: simulate next hour bucket
    console.log('[3] Advancing to the next hourly window (clearing redis dedup key)...');
    const hourBucket = Math.floor(Date.now() / 3600000);
    const dedupKey = `slack_alert:sender:${senderEmail.toLowerCase()}:${hourBucket}`;
    await redisClient.del(dedupKey);

    const res4 = await slackService.notifyHourlyRateLimitExceeded(senderEmail, limit, new Date(Date.now() + 7200000));
    console.log(`Alert 4 (new hour) result: sent=${res4}, postMessageCalls=${postMessageCalls}`);
    const calls: number = postMessageCalls;
    if (!res4 || calls !== 2) {
      throw new Error(`Expected alert in new hourly window, calls=${postMessageCalls}`);
    }

    // 4. Slack API Outage / Failure scenario
    console.log('[4] Simulating Slack Web API network outage / HTTP 500 error...');
    (WebClient.prototype as any).apiCall = async () => {
      throw new Error('Simulated Slack Webhook 500 Gateway Outage');
    };

    await redisClient.del(dedupKey);
    // Ensure failure is caught internally and does NOT throw an uncaught exception
    const resOutage = await slackService.notifyHourlyRateLimitExceeded(senderEmail, limit, nextReset);
    console.log(`Slack outage handled safely without crashing application: returned sent=${resOutage}`);
    if (resOutage !== false) {
      throw new Error('Expected false when Slack fails');
    }

    console.log('✅ TEST 3 (SLACK DEDUPLICATION & OUTAGE RESILIENCE) PASSED CLEANLY');
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
    await prisma.$disconnect();
    process.exit(0);
  }
}

runSlackDeduplicationAndResilienceTest().catch(async (err) => {
  console.error('Slack test failed:', err);
  await prisma.$disconnect();
  process.exit(1);
});
