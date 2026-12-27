import { actionLogger, securityLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';

export interface RateLimitConfig {
    limit: number;
    windowMs: number;
    /**
     * When true, Redis outages or pipeline failures reject requests rather than
     * failing open. Required for authentication, session revocation, and critical mutations.
     */
    failClosed?: boolean;
}

export interface RateLimitOptions {
    failClosed?: boolean;
}

export interface RateLimitResult {
    success: boolean;
    remaining: number;
    limit: number;
    resetTime?: Date;
}

/**
 * Unified Redis-backed fixed-window rate limiter using atomic INCR + EXPIRE (NX).
 *
 * Authentication and destructive endpoints should pass `{ failClosed: true }`
 * so a Redis failure does not disable abuse protection.
 */
export async function rateLimit(key: string, config: RateLimitConfig): Promise<RateLimitResult>;

export async function rateLimit(
    identifier: string,
    limit: number,
    windowSec: number,
    options?: RateLimitOptions
): Promise<RateLimitResult>;

export async function rateLimit(
    key: string,
    configOrLimit: RateLimitConfig | number,
    windowSec?: number,
    options?: RateLimitOptions
): Promise<RateLimitResult> {
    const isNumeric = typeof configOrLimit === 'number';
    const limit = isNumeric ? configOrLimit : configOrLimit.limit;
    const windowInSeconds = isNumeric
        ? (windowSec ?? 60)
        : Math.max(1, Math.ceil(configOrLimit.windowMs / 1000));
    const windowMs = isNumeric ? windowInSeconds * 1000 : configOrLimit.windowMs;
    const failClosed = isNumeric ? Boolean(options?.failClosed) : Boolean(configOrLimit.failClosed);

    try {
        const redisKey = `ratelimit:${key}`;

        const [current] =
            (await redis.multi().incr(redisKey).expire(redisKey, windowInSeconds, 'NX').exec()) ||
            [];

        if (!current || current[1] === null) {
            actionLogger.warn(`[RateLimit] Failed to read current count for ${key}`);
            if (failClosed) {
                return {
                    success: false,
                    remaining: 0,
                    limit,
                    resetTime: new Date(Date.now() + windowMs),
                };
            }
            return { success: true, remaining: limit, limit };
        }

        const count = Number(current[1]);
        const isAllowed = count <= limit;
        const remaining = Math.max(0, limit - count);

        if (!isAllowed) {
            securityLogger.warn(`[RateLimit] Request blocked for key: ${key}`, undefined, {
                key,
                count,
                limit,
            });
        }

        return {
            success: isAllowed,
            remaining,
            limit,
            resetTime: new Date(Date.now() + windowMs),
        };
    } catch (error) {
        actionLogger.error(
            `[RateLimit] Redis error for key: ${key}`,
            error instanceof Error ? error : new Error(String(error))
        );
        if (failClosed) {
            return {
                success: false,
                remaining: 0,
                limit,
                resetTime: new Date(Date.now() + windowMs),
            };
        }
        return { success: true, remaining: limit, limit, resetTime: new Date() };
    }
}
