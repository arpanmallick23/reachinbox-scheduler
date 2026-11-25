import { Redis } from 'ioredis';
import { redisConnection } from '../config/redis.js';

// Keep the limit check and update in one Redis operation
const SLIDING_WINDOW_RATE_LIMITER_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max_limit = tonumber(ARGV[3])
local min_interval = tonumber(ARGV[4])
local job_id = ARGV[5]

local window_start = now - window

-- Drop entries older than the window
redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)

-- Check hourly limit
local current_count = redis.call('ZCARD', key)
if current_count >= max_limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local next_available_time = tonumber(oldest[2]) + window
    local delay_ms = next_available_time - now
    if delay_ms < 1000 then delay_ms = 1000 end
    return { 0, delay_ms, "HOURLY_LIMIT_EXCEEDED" }
end

-- Check minimum gap between emails
local newest = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
if #newest > 0 then
    local last_sent = tonumber(newest[2])
    local diff = now - last_sent
    if diff < min_interval then
        local delay_ms = min_interval - diff
        if delay_ms < 500 then delay_ms = 500 end
        return { 0, delay_ms, "MIN_INTERVAL_VIOLATION" }
    end
end

-- Claim slot
redis.call('ZADD', key, now, job_id)
redis.call('PEXPIRE', key, window + 60000)
return { 1, 0, "OK" }
`;

export interface RateLimitResult {
  allowed: boolean;
  delayMs: number;
  reason: 'OK' | 'HOURLY_LIMIT_EXCEEDED' | 'MIN_INTERVAL_VIOLATION';
}

export class RateLimiterService {
  private client: Redis;

  constructor(client: Redis = redisConnection) {
    this.client = client;
  }

  async checkAndAcquire(
    senderEmail: string,
    jobId: string,
    hourlyLimit: number,
    minIntervalMs: number
  ): Promise<RateLimitResult> {
    const key = `ratelimit:sender:${senderEmail.toLowerCase()}`;
    const now = Date.now();
    const windowMs = 3600000; // 1 hour

    const [allowed, delayMs, reason] = (await this.client.eval(
      SLIDING_WINDOW_RATE_LIMITER_LUA,
      1,
      key,
      now.toString(),
      windowMs.toString(),
      hourlyLimit.toString(),
      minIntervalMs.toString(),
      jobId
    )) as [number, number, string];

    return {
      allowed: allowed === 1,
      delayMs: Number(delayMs),
      reason: reason as RateLimitResult['reason'],
    };
  }
}

export const rateLimiterService = new RateLimiterService();
