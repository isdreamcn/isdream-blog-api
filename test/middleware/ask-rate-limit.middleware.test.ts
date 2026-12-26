import { Context } from '@midwayjs/koa';
import {
  AskRateLimitMiddleware,
  askRateLimiter,
  clientIpOf,
  createRateLimiter,
} from '../../src/middleware/ask-rate-limit.middleware';

const HOUR = 3600 * 1000;

describe('ask-rate-limit：固定窗口限流器', () => {
  let now: jest.SpyInstance;
  let nowAt: number;

  beforeEach(() => {
    nowAt = Date.parse('2026-12-26T00:00:00Z');
    now = jest.spyOn(Date, 'now').mockImplementation(() => nowAt);
  });

  afterEach(() => {
    now.mockRestore();
    askRateLimiter.reset();
  });

  it('限额内放行，第 limit + 1 次拒绝并给出距重试的秒数（向上取整）', () => {
    const limiter = createRateLimiter(2, 3600);
    expect(limiter.check('1.1.1.1')).toEqual({
      allowed: true,
      retryAfterSec: 0,
    });
    expect(limiter.check('1.1.1.1')).toEqual({
      allowed: true,
      retryAfterSec: 0,
    });
    nowAt += 1000;
    expect(limiter.check('1.1.1.1')).toEqual({
      allowed: false,
      retryAfterSec: 3600 - 1,
    });
    // 超限后的请求不延长窗口：重试时间只随时间流逝减少
    nowAt += 999;
    expect(limiter.check('1.1.1.1').retryAfterSec).toBe(3599);
    nowAt += 1;
    expect(limiter.check('1.1.1.1').retryAfterSec).toBe(3598);
  });

  it('不同 IP 各算各的', () => {
    const limiter = createRateLimiter(1, 3600);
    expect(limiter.check('1.1.1.1').allowed).toBe(true);
    expect(limiter.check('2.2.2.2').allowed).toBe(true);
    expect(limiter.check('1.1.1.1').allowed).toBe(false);
  });

  it('窗口过后重新计数', () => {
    const limiter = createRateLimiter(1, 60);
    expect(limiter.check('1.1.1.1').allowed).toBe(true);
    expect(limiter.check('1.1.1.1').allowed).toBe(false);
    nowAt += 60 * 1000 - 1;
    expect(limiter.check('1.1.1.1').allowed).toBe(false);
    nowAt += 1;
    expect(limiter.check('1.1.1.1').allowed).toBe(true);
  });

  it('桶数超上限：先清过期桶；都未过期则全体重置，防伪造地址撑爆内存', () => {
    const limiter = createRateLimiter(1, 3600);
    const total = 10_000;
    for (let i = 0; i < total; i++)
      limiter.check(`10.0.${Math.floor(i / 256)}.${i % 256}`);
    // 早期的桶已过期
    nowAt += HOUR;
    expect(limiter.check('192.0.2.1').allowed).toBe(true);
    expect(limiter.check('10.0.0.0').allowed).toBe(true);

    limiter.reset();
    nowAt += HOUR;
    for (let i = 0; i < total; i++)
      limiter.check(`10.1.${Math.floor(i / 256)}.${i % 256}`);
    // 都未过期：新地址进来触发全体重置，原先已用掉额度的地址恢复
    expect(limiter.check('10.1.0.0').allowed).toBe(false);
    expect(limiter.check('192.0.2.2').allowed).toBe(true);
    expect(limiter.check('10.1.0.0').allowed).toBe(true);
  });
});

describe('ask-rate-limit：客户端 IP 解析', () => {
  const ctxOf = (headers: Record<string, string>, ip = '10.9.9.9') =>
    ({
      get: (name: string) => headers[name.toLowerCase()] ?? '',
      ip,
    }) as unknown as Pick<Context, 'get' | 'ip'>;

  it('X-Forwarded-For 取末段：首段可被客户端伪造，末段才是单层反代追加的真实地址', () => {
    expect(clientIpOf(ctxOf({ 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }))).toBe(
      '1.2.3.4'
    );
    expect(clientIpOf(ctxOf({ 'x-forwarded-for': ' 1.2.3.4 ' }))).toBe(
      '1.2.3.4'
    );
  });

  it('没有 X-Forwarded-For 时取 X-Real-IP，再没有取连接层地址', () => {
    expect(clientIpOf(ctxOf({ 'x-real-ip': '5.5.5.5' }))).toBe('5.5.5.5');
    expect(clientIpOf(ctxOf({}))).toBe('10.9.9.9');
  });
});

describe('ask-rate-limit：中间件', () => {
  const run = (ip: string) => {
    const set = jest.fn();
    const ctx = {
      get: (name: string) => (name === 'x-real-ip' ? ip : ''),
      set,
    } as unknown as Context;
    const next = jest.fn().mockResolvedValue('ok');
    return {
      next,
      set,
      promise: new AskRateLimitMiddleware().resolve()(ctx, next),
    };
  };

  afterEach(() => {
    askRateLimiter.reset();
  });

  it('每 IP 每小时 60 次：前 60 次放行，第 61 次 429 并带 Retry-After', async () => {
    for (let i = 0; i < 60; i++) {
      expect(await run('8.8.8.8').promise).toBe('ok');
    }
    const blocked = run('8.8.8.8');
    await expect(blocked.promise).rejects.toMatchObject({
      status: 429,
      message: '请求过于频繁，请 3600 秒后再试',
    });
    expect(blocked.set).toHaveBeenCalledWith('Retry-After', '3600');
    expect(blocked.next).not.toHaveBeenCalled();
    // 别的 IP 不受影响
    expect(await run('9.9.9.9').promise).toBe('ok');
  });
});
