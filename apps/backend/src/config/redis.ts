import { Redis, RedisOptions } from 'ioredis';
import { config } from '../config/env.js';

export function getBaseRedisOptions(): RedisOptions {
  return {
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password,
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
