import { Router, Response } from 'express';
import { requireAuth, AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { slackService, getSlackOAuthStatus } from '../services/slack.service.js';
import { config } from '../config/env.js';

export const slackRouter = Router();

slackRouter.get('/slack/oauth/config', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  const status = getSlackOAuthStatus();
  res.status(200).json({
    isConfigured: status.isConfigured,
    clientId: status.clientId,
    maskedClientId: status.maskedClientId,
    hasClientSecret: status.hasClientSecret,
    redirectUri: status.redirectUri,
  });
});

slackRouter.get('/slack/oauth/url', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { isConfigured, clientId, redirectUri } = getSlackOAuthStatus();
  if (!isConfigured) {
    return res.status(503).json({
      error: 'Slack OAuth is not configured. Please set valid SLACK_CLIENT_ID and SLACK_CLIENT_SECRET in .env',
    });
  }

  const state = slackService.generateOAuthState(req.user!.userId);
  const encodedRedirect = encodeURIComponent(redirectUri);
  const scope = encodeURIComponent('chat:write,chat:write.public,channels:read,groups:read,channels:join,incoming-webhook');

  const url = `https://slack.com/oauth/v2/authorize?client_id=${clientId}&scope=${scope}&redirect_uri=${encodedRedirect}&state=${state}`;
  res.status(200).json({ url, state });
});

slackRouter.get('/slack/oauth/callback', async (req, res) => {
  const code = req.query.code as string;
  const state = req.query.state as string;
  const error = req.query.error as string;

  if (error) {
    return res.redirect(`${config.frontendUrl}/?slack_error=${encodeURIComponent(error)}`);
  }

  if (!code) {
    return res.redirect(`${config.frontendUrl}/?slack_error=missing_code`);
  }

  try {
    if (!state) {
      return res.redirect(`${config.frontendUrl}/?slack_error=missing_state`);
    }
    const decoded = JSON.parse(Buffer.from(state, 'base64url').toString('utf8'));
    if (!decoded.userId) {
      return res.redirect(`${config.frontendUrl}/?slack_error=invalid_state`);
    }

    if (!slackService.validateOAuthState(state, decoded.userId)) {
      return res.redirect(`${config.frontendUrl}/?slack_error=expired_state`);
    }

    await slackService.exchangeCodeForToken(code, decoded.userId);
    res.redirect(`${config.frontendUrl}/?slack_connected=true`);
  } catch (err: any) {
    res.redirect(`${config.frontendUrl}/?slack_error=${encodeURIComponent(err.message || 'oauth_exchange_failed')}`);
  }
});

slackRouter.post('/slack/oauth/callback', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { code, state } = req.body;
  if (!code) {
    return res.status(400).json({ error: 'OAuth code is required' });
  }

  if (state && !slackService.validateOAuthState(state, req.user!.userId)) {
    return res.status(403).json({ error: 'Invalid or expired OAuth state parameter (CSRF protection)' });
  }

  try {
    const integration = await slackService.exchangeCodeForToken(code, req.user!.userId);
    res.status(200).json({
      message: 'Slack workspace connected successfully',
      integration: {
        id: integration.id,
        teamId: integration.teamId,
        teamName: integration.teamName,
        channelId: integration.channelId,
        channelName: integration.channelName,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to exchange Slack OAuth code' });
  }
});

slackRouter.post('/slack/disconnect', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { teamId } = req.body;
  if (!teamId) {
    return res.status(400).json({ error: 'teamId is required' });
  }

  try {
    const success = await slackService.disconnect(req.user!.userId, teamId);
    res.status(200).json({ success, message: 'Slack integration disconnected' });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to disconnect Slack' });
  }
});

slackRouter.post('/slack/channel', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const { teamId, channelId, channelName } = req.body;
  if (!teamId || !channelId) {
    return res.status(400).json({ error: 'teamId and channelId are required' });
  }

  try {
    const updated = await slackService.setChannel(req.user!.userId, teamId, channelId, channelName);
    res.status(200).json({ success: true, updated });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update Slack channel' });
  }
});
