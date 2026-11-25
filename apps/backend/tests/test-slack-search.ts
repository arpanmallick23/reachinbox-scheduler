import '../src/config/env.js';
import { RedisMemoryServer } from 'redis-memory-server';
import { Redis } from 'ioredis';
import { prisma, EmailStatus } from '../src/db/prisma.js';
import { SlackService } from '../src/services/slack.service.js';
import { elasticsearchService } from '../src/services/elasticsearch.service.js';

async function verifySlackAndSearch() {
  console.log('=== VERIFYING SLACK LIFECYCLE & ELASTICSEARCH QUERYING ===');
  let redisServer: RedisMemoryServer | null = null;
  let redisClient: Redis | null = null;

  try {
    redisServer = new RedisMemoryServer();
    const host = await redisServer.getHost();
    const port = await redisServer.getPort();
    redisClient = new Redis({ host, port, maxRetriesPerRequest: null });

    const slackService = new SlackService(redisClient);

  const user = await prisma.user.upsert({
    where: { email: 'slack_search_audit@reachinbox.local' },
    update: {},
    create: { email: 'slack_search_audit@reachinbox.local', name: 'Audit User' },
  });

  const sender = await prisma.emailSender.upsert({
    where: { userId_email: { userId: user.id, email: 'sender_audit@reachinbox.local' } },
    update: {},
    create: { userId: user.id, email: 'sender_audit@reachinbox.local' },
  });

  // 1. SLACK COMPLETE LIFECYCLE TEST
  console.log('\n--- Section 1: Slack Complete Lifecycle Audit ---');
  const teamId = 'T_AUDIT_LIFECYCLE';

  // A. Connect / Upsert
  await prisma.slackIntegration.upsert({
    where: { userId_teamId: { userId: user.id, teamId } },
    update: { channelId: 'C_ORIGINAL', channelName: '#general' },
    create: {
      userId: user.id,
      teamId,
      teamName: 'Lifecycle Test Org',
      channelId: 'C_ORIGINAL',
      channelName: '#general',
      encryptedBotToken: 'dummy:encrypted:token',
    },
  });
  console.log('A. Connected Slack workspace verified in DB');

  // B. Update Channel
  const updatedChannel = await slackService.setChannel(user.id, teamId, 'C_UPDATED', '#alerts');
  console.log(`B. Channel updated to: ${updatedChannel.channelName} (${updatedChannel.channelId})`);
  if (updatedChannel.channelId !== 'C_UPDATED' || updatedChannel.channelName !== '#alerts') {
    throw new Error('Slack channel update failed');
  }

  // C. Disconnect
  const disconnected = await slackService.disconnect(user.id, teamId);
  console.log(`C. Disconnected successfully: ${disconnected}`);
  const remaining = await prisma.slackIntegration.findFirst({ where: { userId: user.id, teamId } });
  if (remaining !== null) {
    throw new Error('Slack integration record was not deleted upon disconnect');
  }

  // D. Reconnect
  await prisma.slackIntegration.create({
    data: {
      userId: user.id,
      teamId,
      teamName: 'Lifecycle Test Org Reconnected',
      channelId: 'C_RECONNECTED',
      channelName: '#reconnected',
      encryptedBotToken: 'dummy:encrypted:token',
    },
  });
  const reconnected = await prisma.slackIntegration.findFirst({ where: { userId: user.id, teamId } });
  console.log(`D. Reconnected workspace verified: ${reconnected?.teamName}`);
  if (!reconnected) throw new Error('Reconnect failed');

  // E. Disconnected tolerance test: ensure notify does not throw when Slack is disconnected or invalid
  const dummySenderEmail = 'dummy_unlinked_sender@reachinbox.local';
  const alertSent = await slackService.notifyHourlyRateLimitExceeded(dummySenderEmail, 100, new Date());
  console.log(`E. Unlinked sender alert returned: ${alertSent} (expected: false without throwing)`);
  console.log('✅ Section 1 Passed: Complete Slack connect/update/disconnect/reconnect lifecycle verified.');

  // 2. ELASTICSEARCH SEARCH & TENANT ISOLATION TEST
  console.log('\n--- Section 2: Elasticsearch Search Query & Tenant Isolation ---');
  // Seed two emails under this user
  const email1 = await prisma.emailSchedule.create({
    data: {
      userId: user.id,
      senderId: sender.id,
      subject: 'Quarterly Sales Pipeline Review',
      body: 'Detailed pipeline metrics for Q4',
      status: EmailStatus.SCHEDULED,
      scheduledAt: new Date(Date.now() + 3600000),
      recipients: { create: [{ email: 'investor_alpha@example.com' }] },
    },
  });

  const email2 = await prisma.emailSchedule.create({
    data: {
      userId: user.id,
      senderId: sender.id,
      subject: 'Product Launch Invitation',
      body: 'You are invited to the ReachInbox launch event',
      status: EmailStatus.SENT,
      sentAt: new Date(),
      scheduledAt: new Date(),
      recipients: { create: [{ email: 'lead_beta@example.com' }] },
    },
  });

  // Search by Subject
  const searchSubject = await elasticsearchService.searchEmails(user.id, 'Quarterly');
  console.log(`Search by subject 'Quarterly': found ${searchSubject.total} items`);
  console.log(`Matched subject: "${searchSubject.data[0]?.subject}"`);
  if (searchSubject.total === 0 || !searchSubject.data[0]?.subject.includes('Quarterly')) {
    throw new Error('Search by subject failed');
  }

  // Search by Recipient Email
  const searchRecipient = await elasticsearchService.searchEmails(user.id, undefined, undefined, 'lead_beta@example.com');
  console.log(`Search by recipient 'lead_beta@example.com': found ${searchRecipient.total} items`);
  if (searchRecipient.total === 0) {
    throw new Error('Search by recipient failed');
  }

  // Tenant Isolation: Another user searching should find 0 items
  const otherUserSearch = await elasticsearchService.searchEmails('foreign-user-id-999', 'Quarterly');
  console.log(`Foreign user search results: ${otherUserSearch.total} (expected: 0)`);
  if (otherUserSearch.total !== 0) {
    throw new Error('Tenant isolation violated: foreign user could see private emails');
  }
  console.log('✅ Section 2 Passed: Subject search, recipient search, and tenant isolation verified.');

    console.log('\n=== ALL SLACK & SEARCH AUDIT VERIFICATIONS PASSED ===');
    process.exit(0);
  } finally {
    if (redisClient) await redisClient.quit();
    if (redisServer) await redisServer.stop();
  }
}

verifySlackAndSearch().catch((err) => {
  console.error('\n❌ Verification Failed:', err);
  process.exit(1);
});
