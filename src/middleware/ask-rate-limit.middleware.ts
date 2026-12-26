import { Middleware, MidwayHttpError, HttpStatus } from '@midwayjs/core';
import type { IMiddleware } from '@midwayjs/core';
import { Context, NextFunction } from '@midwayjs/koa';

/**
 * 匿名问答限流：固定窗口计数，超限 429 + Retry-After。
 *
 * 问答每次都消耗模型额度，固定每 IP 每小时 60 次（不做配置项，阈值按个人博客加少量访客定）。
 * 计数在进程内存里：多实例部署时各算各的。
 */

/** 桶数上限：伪造 X-Forwarded-For 可以无限造桶，超限先清过期的，仍超则全体重置（宁可短暂放开限流，不 OOM） */
const MAX_BUCKETS = 10_000;

interface Bucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(limit: number, windowSec: number) {
  const buckets = new Map<string, Bucket>();

  return {
    check(ip: string): { allowed: boolean; retryAfterSec: number } {
      const now = Date.now();
      const bucket = buckets.get(ip);
      if (!bucket || now >= bucket.resetAt) {
        if (buckets.size >= MAX_BUCKETS) {
          for (const [key, expired] of buckets) {
            if (now >= expired.resetAt) buckets.delete(key);
          }
          if (buckets.size >= MAX_BUCKETS) buckets.clear();
        }
        buckets.set(ip, { count: 1, resetAt: now + windowSec * 1000 });
        return { allowed: true, retryAfterSec: 0 };
      }
      bucket.count++;
      if (bucket.count > limit) {
        return {
          allowed: false,
          retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000),
        };
      }
      return { allowed: true, retryAfterSec: 0 };
    },

    reset(): void {
      buckets.clear();
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

/** 生产实例 */
export const askRateLimiter = createRateLimiter(60, 3600);

/**
 * 客户端 IP：X-Forwarded-For 取末段（单层反代追加真实地址，首段可被客户端伪造）
 * → X-Real-IP → 连接层地址
 */
export function clientIpOf(ctx: Pick<Context, 'get' | 'ip'>): string {
  const last = ctx.get('x-forwarded-for').split(',').at(-1)?.trim();
  if (last) return last;
  const real = ctx.get('x-real-ip').trim();
  if (real) return real;
  return ctx.ip || 'unknown';
}

/**
 * 挂在问答路由上、先于参数校验执行：非法请求不触网关，但同样占额度
 */
@Middleware()
export class AskRateLimitMiddleware implements IMiddleware<
  Context,
  NextFunction
> {
  static getName(): string {
    return 'ask-rate-limit';
  }

  resolve() {
    return async (ctx: Context, next: NextFunction) => {
      const { allowed, retryAfterSec } = askRateLimiter.check(clientIpOf(ctx));
      if (!allowed) {
        ctx.set('Retry-After', String(retryAfterSec));
        throw new MidwayHttpError(
          `请求过于频繁，请 ${retryAfterSec} 秒后再试`,
          HttpStatus.TOO_MANY_REQUESTS
        );
      }
      return await next();
    };
  }
}
