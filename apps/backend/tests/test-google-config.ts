process.env.TEST_MODE = 'true';
import '../src/config/env.js';
import http from 'http';
import app from '../src/server.js';
import { getGoogleOAuthStatus } from '../src/services/auth.service.js';

async function testGoogleOAuthConfig() {
  console.log('=== VERIFYING GOOGLE OAUTH CONFIGURATION & DIAGNOSTICS ===');

  // 1. Direct service status inspection
  const status = getGoogleOAuthStatus();
  console.log('[1] Local Google OAuth status:', status);

  // 2. HTTP Route test
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as any).port;

  const res = await new Promise<{ status: number; body: any }>((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/api/auth/google/config`, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        resolve({ status: res.statusCode || 500, body: JSON.parse(data) });
      });
    }).on('error', reject);
  });

  server.close();

  console.log(`[2] GET /api/auth/google/config status: ${res.status}`);
  console.log('[3] Route response:', res.body);

  if (res.status !== 200) {
    throw new Error(`Expected 200, got ${res.status}`);
  }

  if (typeof res.body.isConfigured !== 'boolean') {
    throw new Error('Expected isConfigured boolean in response');
  }

  // Ensure secrets are never exposed in the response
  if (res.body.clientSecret || res.body.hasClientSecret === undefined) {
    throw new Error('Security check failed: Secret leaked or missing configuration flag');
  }

  console.log('✅ GOOGLE OAUTH CONFIGURATION AND SAFE DIAGNOSTICS VERIFIED');
  process.exit(0);
}

testGoogleOAuthConfig().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
