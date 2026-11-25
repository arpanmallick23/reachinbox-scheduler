import { OAuth2Client } from 'google-auth-library';
import { prisma, Role } from '../db/prisma.js';
import { generateJwtToken } from '../utils/jwt.js';
import { encryptToken } from '../utils/crypto.js';
import { config } from '../config/env.js';

export interface GoogleAuthResult {
  token: string;
  user: {
    id: string;
    email: string;
    name: string | null;
    picture?: string | null;
    role: Role;
  };
}

export function getGoogleOAuthStatus() {
  const rawClientId = config.google.clientId.trim();
  const rawSecret = config.google.clientSecret.trim();

  const isConfigured =
    rawClientId.length > 0 &&
    !rawClientId.includes('your-google-client-id') &&
    rawClientId.endsWith('.apps.googleusercontent.com');

  const maskedClientId = isConfigured
    ? `${rawClientId.substring(0, 12)}...apps.googleusercontent.com`
    : null;

  return {
    isConfigured,
    clientId: isConfigured ? rawClientId : '',
    maskedClientId,
    hasClientSecret: rawSecret.length > 0 && !rawSecret.includes('your-google-client-secret'),
  };
}

export class AuthService {
  private getClient(): OAuth2Client {
    const { isConfigured, clientId } = getGoogleOAuthStatus();
    if (!isConfigured) {
      throw new Error(
        'Google OAuth client is unconfigured or using placeholder credentials. Please set valid GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.'
      );
    }
    return new OAuth2Client(clientId);
  }

  async verifyGoogleIdToken(idToken: string) {
    const { isConfigured, clientId } = getGoogleOAuthStatus();
    if (!isConfigured) {
      throw new Error('Google OAuth is not configured on the backend');
    }

    const client = this.getClient();
    const ticket = await client.verifyIdToken({
      idToken,
      audience: clientId,
    });
    const payload = ticket.getPayload();
    if (!payload) {
      throw new Error('Google ID token verification failed: empty payload');
    }

    const validIssuers = ['accounts.google.com', 'https://accounts.google.com'];
    if (!payload.iss || !validIssuers.includes(payload.iss)) {
      throw new Error(`Invalid token issuer: ${payload.iss}`);
    }

    if (!payload.email_verified) {
      throw new Error('Google email is not verified');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) {
      throw new Error('Google ID token has expired');
    }

    return payload;
  }

  async authenticateWithGoogle(idToken: string): Promise<GoogleAuthResult> {
    const payload = await this.verifyGoogleIdToken(idToken);
    if (!payload || !payload.email) {
      throw new Error('Invalid Google ID token payload');
    }

    const email = payload.email.toLowerCase();
    const googleId = payload.sub;
    const name = payload.name || null;
    const picture = payload.picture || null;

    let user = await prisma.user.findFirst({
      where: { OR: [{ googleId }, { email }] },
    });

    if (user) {
      if (!user.googleId) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { googleId, name: name || user.name },
        });
      }
    } else {
      user = await prisma.user.create({
        data: {
          email,
          googleId,
          name,
          role: Role.USER,
        },
      });

      await prisma.emailSender.create({
        data: {
          userId: user.id,
          email,
          name: name || 'Default Sender',
          hourlyLimit: 100,
          minIntervalMs: 2000,
        },
      });
    }

    const jwtToken = generateJwtToken({
      userId: user.id,
      email: user.email,
      role: user.role,
    });

    return {
      token: jwtToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        picture,
        role: user.role,
      },
    };
  }
}

export const authService = new AuthService();
