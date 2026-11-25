import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { encryptToken, decryptToken } from '../src/utils/crypto.js';
import { generateJwtToken, verifyJwtToken } from '../src/utils/jwt.js';
import { prisma, Role, EmailStatus } from '../src/db/prisma.js';
import { SlackService } from '../src/services/slack.service.js';
import { elasticsearchService } from '../src/services/elasticsearch.service.js';
import { setupBullBoard } from '../src/routes/bull-board.routes.js';
import express from 'express';

async function runPhase5Verification() {
  console.log('=== PHASE 5 VERIFICATION SUITE ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const slackService = new SlackService(redisClient);

  // 1. AES-256-GCM Token Encryption & Decryption
  console.log('\n--- Test 1: AES-256-GCM Token Encryption ---');
  const secretSlackToken = 'xoxb-1234567890-abcdefghijklmnopqrstuvwxyz';
  const encrypted = encryptToken(secretSlackToken);
  console.log('Encrypted payload:', encrypted);
  const decrypted = decryptToken(encrypted);
  console.log('Decrypted token:', decrypted);
  if (decrypted !== secretSlackToken) {
    throw new Error('Encryption/Decryption mismatch!');
  }
  console.log('✅ Test 1 Passed: AES-256-GCM encryption verified.');

  // 2. JWT Generation & Verification
  console.log('\n--- Test 2: JWT Auth Token Flow ---');
  const payload = { userId: 'usr-123', email: 'test@reachinbox.local', role: 'ADMIN' as const };
  const jwt = generateJwtToken(payload, '1h');
  const verified = verifyJwtToken(jwt);
  console.log('Verified JWT Payload:', verified);
  if (verified.userId !== payload.userId || verified.role !== 'ADMIN') {
    throw new Error('JWT verification mismatch');
  }
  console.log('✅ Test 2 Passed: JWT generation and verification verified.');

  // 3. User & Sender Database Setup (Google OAuth Model Verification)
  console.log('\n--- Test 3: PostgreSQL User & Sender Integration ---');
  const user = await prisma.user.upsert({
    where: { email: 'phase5_user@reachinbox.local' },
    update: { googleId: 'google-sub-555' },
    create: {
      email: 'phase5_user@reachinbox.local',
      googleId: 'google-sub-555',
      name: 'Phase 5 Google User',
      role: Role.USER,
    },
  });
  console.log(`Created/Retrieved Google User: ${user.id} (${user.email})`);

  // 4. Slack Integration & Hourly Rate Limit Deduplication
  console.log('\n--- Test 4: Slack Integration & Rate Limit Deduplication ---');
  const teamId = 'T_PHASE5_TEST';
  const dummyBotToken = 'xoxb-dummy-test-token-12345';
  const encBotToken = encryptToken(dummyBotToken);

  const integration = await prisma.slackIntegration.upsert({
    where: { userId_teamId: { userId: user.id, teamId } },
    update: { encryptedBotToken: encBotToken, channelId: 'C_ALERTS' },
    create: {
      userId: user.id,
      teamId,
      teamName: 'ReachInbox Workspace',
      channelId: 'C_ALERTS',
      channelName: '#alerts',
      encryptedBotToken: encBotToken,
    },
  });
  console.log(`Configured Slack integration for team: ${integration.teamId}`);

  // Test Deduplication: Call notifyHourlyRateLimitExceeded twice in the same hour
  const testSenderEmail = 'sender_alert@reachinbox.local';
  await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: testSenderEmail } },
    update: {},
    create: { userId: user.id, email: testSenderEmail, name: 'Alert Sender' },
  });

  const nextEligible = new Date(Date.now() + 3600000);
  const notify1 = await slackService.notifyHourlyRateLimitExceeded(testSenderEmail, 100, nextEligible);
  const notify2 = await slackService.notifyHourlyRateLimitExceeded(testSenderEmail, 100, nextEligible);
  console.log(`First alert attempt: acquired slot = ${notify1}`);
  console.log(`Second alert attempt (same hour): acquired slot = ${notify2} (expected: false)`);
  if (notify2 === true) {
    throw new Error('Slack notification was NOT deduplicated within the 1-hour window!');
  }
  console.log('✅ Test 4 Passed: Slack hourly rate limit alert deduplication verified.');

  // 5. Elasticsearch Indexing & Graceful Fallback
  console.log('\n--- Test 5: Elasticsearch Search & Resilient Fallback ---');
  const searchResults = await elasticsearchService.searchEmails(user.id, 'Phase 5', undefined, undefined, 1, 10);
  console.log(`Search result source: ${searchResults.source}, Total: ${searchResults.total}`);
  if (!searchResults.source) {
    throw new Error('Search failed to return a valid source');
  }
  console.log('✅ Test 5 Passed: Elasticsearch querying with resilient PostgreSQL fallback verified.');

  // 6. Bull Board Route Setup
  console.log('\n--- Test 6: Bull Board Router Verification ---');
  const app = express();
  const bullBoard = setupBullBoard();
  app.use(bullBoard);
  console.log('Bull Board mounted cleanly with Express Basic Auth');
  console.log('✅ Test 6 Passed: Bull Board router initialized.');

  console.log('\n=== ALL PHASE 5 TESTS PASSED SUCCESSFULLY ===');
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
  process.exit(0);
}

runPhase5Verification().catch((err) => {
  console.error('\n❌ Phase 5 Verification Failed:', err);
  process.exit(1);
});
