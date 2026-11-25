import { WebClient } from '@slack/web-api';
import { prisma } from '../db/prisma.js';
import { encryptToken, decryptToken } from '../utils/crypto.js';
import { redisConnection } from '../config/redis.js';
import { config } from '../config/env.js';

export function getSlackOAuthStatus() {
  const rawClientId = config.slack.clientId.trim();
  const rawSecret = config.slack.clientSecret.trim();

  const isConfigured =
    rawClientId.length > 0 &&
    !rawClientId.includes('your-slack-client-id') &&
    rawSecret.length > 0 &&
    !rawSecret.includes('your-slack-client-secret');

  const maskedClientId = isConfigured
    ? `${rawClientId.substring(0, 6)}...${rawClientId.slice(-4)}`
    : null;

  return {
    isConfigured,
    clientId: isConfigured ? rawClientId : '',
    maskedClientId,
    hasClientSecret: isConfigured,
    redirectUri: config.slack.redirectUri,
  };
}

export class SlackService {
  private redis: any;

  constructor(customRedis?: any) {
    this.redis = customRedis || redisConnection;
  }
  generateOAuthState(userId: string): string {
    const nonce = Math.random().toString(36).substring(2);
    const timestamp = Date.now();
    return Buffer.from(JSON.stringify({ userId, nonce, timestamp })).toString('base64url');
  }

  validateOAuthState(state: string, expectedUserId: string): boolean {
    try {
      const decoded = JSON.parse(Buffer.from(state, 'base64url').toString('utf8'));
      if (decoded.userId !== expectedUserId) return false;
      // Expire state after 15 minutes
      if (Date.now() - decoded.timestamp > 15 * 60 * 1000) return false;
      return true;
    } catch {
      return false;
    }
  }

  async exchangeCodeForToken(code: string, userId: string) {
    const { isConfigured, clientId, redirectUri } = getSlackOAuthStatus();
    if (!isConfigured) {
      throw new Error('Slack OAuth is not configured. Please set valid SLACK_CLIENT_ID and SLACK_CLIENT_SECRET.');
    }

    const client = new WebClient();
    const response = await client.oauth.v2.access({
      client_id: clientId,
      client_secret: config.slack.clientSecret,
      code,
      redirect_uri: redirectUri,
    });

    if (!response.ok || !response.access_token || !response.team) {
      throw new Error(response.error || 'Slack OAuth access exchange failed');
    }

    const encryptedToken = encryptToken(response.access_token);
    const teamId = response.team.id as string;
    const teamName = response.team.name as string;
    const channelId = response.incoming_webhook?.channel_id || null;
    const channelName = response.incoming_webhook?.channel || null;

    // Upsert integration into PostgreSQL
    const integration = await prisma.slackIntegration.upsert({
      where: {
        userId_teamId: {
          userId,
          teamId,
        },
      },
      update: {
        teamName,
        channelId,
        channelName,
        encryptedBotToken: encryptedToken,
      },
      create: {
        userId,
        teamId,
        teamName,
        channelId,
        channelName,
        encryptedBotToken: encryptedToken,
      },
    });

    return integration;
  }

  async disconnect(userId: string, teamId: string): Promise<boolean> {
    const deleted = await prisma.slackIntegration.deleteMany({
      where: { userId, teamId },
    });
    return deleted.count > 0;
  }

  async setChannel(userId: string, teamId: string, channelId: string, channelName?: string) {
    return prisma.slackIntegration.update({
      where: { userId_teamId: { userId, teamId } },
      data: { channelId, channelName },
    });
  }

  // Real Slack rate limit alerting with 1-hour Redis deduplication window
  async notifyHourlyRateLimitExceeded(
    senderEmail: string,
    hourlyLimit: number,
    nextEligibleDate: Date
  ): Promise<boolean> {
    const hourBucket = Math.floor(Date.now() / 3600000);
    const dedupKey = `slack_alert:sender:${senderEmail.toLowerCase()}:${hourBucket}`;

    // One alert per sender per hour
    const acquired = await this.redis.set(dedupKey, '1', 'EX', 3600, 'NX');
    if (!acquired) {
      return false;
    }

    const sender = await prisma.emailSender.findFirst({
      where: { email: senderEmail },
      include: {
        user: {
          include: { slackIntegrations: true },
        },
      },
    });

    if (!sender || sender.user.slackIntegrations.length === 0) {
      return false;
    }

    let sent = false;
    for (const integration of sender.user.slackIntegrations) {
      try {
        const decryptedBotToken = decryptToken(integration.encryptedBotToken);
        const slack = new WebClient(decryptedBotToken);
        const targetChannel = integration.channelId;

        if (!targetChannel) continue;

        await slack.chat.postMessage({
          channel: targetChannel,
          text: `⚠️ *Email Scheduler Alert*: Sender \`${senderEmail}\` has exceeded its hourly quota of ${hourlyLimit} emails. Next eligible dispatch time is ${nextEligibleDate.toLocaleTimeString()}.`,
        });
        sent = true;
      } catch (err) {
        console.error(`Failed to post message to Slack team ${integration.teamId}:`, err);
      }
    }

    return sent;
  }
}

export const slackService = new SlackService();
