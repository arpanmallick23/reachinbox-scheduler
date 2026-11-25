import { Redis, RedisOptions } from 'ioredis';
import { config } from '../config/env.js';

export function getBaseRedisOptions(): RedisOptions {
  const isUpstash = config.redis.host.includes('upstash.io');
  const enableTls = isUpstash || process.env.REDIS_TLS === 'true';

  return {
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password,
    tls: enableTls ? {} : undefined,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    connectTimeout: 10000,
    retryStrategy(times) {
      return Math.min(times * 100, 3000);
    },
  };
}

// Standard Redis commands (rate limiting, outbox, slack)
export const redisConnection = new Redis({
  ...getBaseRedisOptions(),
  commandTimeout: 10000,
});

redisConnection.on('connect', () => {
  const maskedHost = config.redis.host;
  const port = config.redis.port;
  const authStatus = config.redis.password ? 'password-configured' : 'no-password';
  console.log(`[Redis] Client connected successfully to ${maskedHost}:${port} (${authStatus})`);
});

redisConnection.on('error', (err: any) => {
  if (err.code !== 'ECONNREFUSED') {
    console.warn(`[Redis Diagnostic] Connection event: ${err.message}`);
  }
});

// BullMQ blocking commands (BZPOPMIN / BRPOPLPUSH / XREAD) must not have commandTimeout
export function createRedisClient(): Redis {
  const client = new Redis(getBaseRedisOptions());
  client.on('error', (err: any) => {
    if (err.code !== 'ECONNREFUSED') {
      console.warn(`[Redis Worker Client] Connection event: ${err.message}`);
    }
  });
  return client;
}
