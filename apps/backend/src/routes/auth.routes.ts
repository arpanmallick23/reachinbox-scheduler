import { Router, Response } from 'express';
import { authService, getGoogleOAuthStatus } from '../services/auth.service.js';
import { requireAuth, AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { prisma } from '../db/prisma.js';

export const authRouter = Router();

authRouter.get('/auth/google/config', (req, res) => {
  const status = getGoogleOAuthStatus();
  res.status(200).json({
    isConfigured: status.isConfigured,
    clientId: status.clientId,
    maskedClientId: status.maskedClientId,
    hasClientSecret: status.hasClientSecret,
  });
});

authRouter.post('/auth/google', async (req, res) => {
  const { idToken } = req.body;
  if (!idToken) {
    return res.status(400).json({ error: 'idToken is required' });
  }

  try {
    const result = await authService.authenticateWithGoogle(idToken);
    res.status(200).json(result);
  } catch (err: any) {
    res.status(401).json({ error: err.message || 'Google authentication failed' });
  }
});

authRouter.get('/auth/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
        emailSenders: true,
        slackIntegrations: {
          select: {
            id: true,
            teamId: true,
            teamName: true,
            channelId: true,
            channelName: true,
          },
        },
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.status(200).json({ user });
  } catch (err: any) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

authRouter.post('/auth/logout', requireAuth, (_req, res) => {
  res.status(200).json({ message: 'Successfully logged out' });
});
