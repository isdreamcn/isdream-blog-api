import { createApp, close, createHttpRequest } from '@midwayjs/mock';
import { Framework } from '@midwayjs/koa';
import { Readable } from 'node:stream';
import {
  AI_NOT_CONFIGURED,
  AiGatewayService,
} from '../../src/service/ai-gateway.service';
import { KbSyncService } from '../../src/service/kb-sync.service';
import { askRateLimiter } from '../../src/middleware/ask-rate-limit.middleware';

// 取自 .env.local 的 KOA_GLOBAL_PREFIX
const prefix = '/v1';

/** 网关事件流的一小段原文：首块带参考资料、一个增量块、结束标记 */
const SSE_TEXT = [
  'data: {"choices":[{"delta":{"role":"assistant"},"index":0}],"sources":[{"doc_id":"article:1","title":"标题","url":"https://blog.example/article/1","chunk_indexes":[0]}]}',
  '',
  'data: {"choices":[{"delta":{"content":"你好"},"index":0}]}',
  '',
  'data: {"choices":[],"usage":{"total_tokens":12}}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n');

describe('knowledge 接口', () => {
  let app: Awaited<ReturnType<typeof createApp>>;
  let gateway: AiGatewayService;
  let start: jest.SpyInstance;

  beforeAll(async () => {
    // 在启动应用之前就盯住 start
    start = jest.spyOn(KbSyncService.prototype, 'start');
    app = await createApp<Framework>();
    gateway = await app.getApplicationContext().getAsync(AiGatewayService);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await close(app);
  });

  afterEach(() => {
    // 限流计数是进程内的，按 IP 累计，用例之间要清
    askRateLimiter.reset();
    jest.restoreAllMocks();
  });

  // jest 连的是本地 MySQL：应用启动时若拉起同步循环，本机配了 AI 键的话用例会真的向网关入库。
  // 放在本文件第一条：afterEach 会还原所有 spy
  it('启动应用时不拉起同步循环', () => {
    expect(start).not.toHaveBeenCalled();
  });

  it('未启用：info 走信封且不带示例问题；ask 返回 503 与配置提示', async () => {
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(false);

    const info = await createHttpRequest(app).get(`${prefix}/knowledge/info`);
    expect(info.status).toBe(200);
    expect(info.body).toEqual({
      code: 200,
      message: 'OK',
      data: { enabled: false, examples: [] },
    });

    const ask = await createHttpRequest(app)
      .post(`${prefix}/knowledge/ask`)
      .send({ question: '问题' });
    expect(ask.status).toBe(503);
    expect(ask.body).toEqual({ code: 503, message: AI_NOT_CONFIGURED });
  });

  it('已启用：info 用最近创建的文章生成示例问题', async () => {
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);

    const result = await createHttpRequest(app).get(`${prefix}/knowledge/info`);
    const { enabled, examples } = result.body.data;
    expect(enabled).toBe(true);
    expect(examples.length).toBeGreaterThan(0);
    expect(examples.length).toBeLessThanOrEqual(3);
    for (const example of examples) {
      expect(example).toMatch(/^「.+」讲了什么？$/);
    }
  });

  it('管理接口未登录返回 401', async () => {
    // 只验证鉴权：已登录的批量操作会重置全表，不能对着本地开发库跑
    const client = createHttpRequest(app);
    expect((await client.get(`${prefix}/knowledge/status`)).status).toBe(401);
    expect(
      (await client.post(`${prefix}/knowledge/rebuild`).send({})).status
    ).toBe(401);
    expect(
      (await client.post(`${prefix}/knowledge/retry-failures`).send({})).status
    ).toBe(401);
  });

  // 校验失败是框架默认的 422，与项目其他接口一致
  it('参数校验：问题缺失、空白、超长都返回 422 与中文文案', async () => {
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);
    const ask = jest
      .spyOn(gateway, 'ask')
      .mockImplementation(async () => Readable.from([SSE_TEXT]));
    const client = createHttpRequest(app);
    const post = (question: unknown) =>
      client.post(`${prefix}/knowledge/ask`).send({ question });

    expect((await post(undefined)).body).toEqual({
      code: 422,
      message: '问题不能为空',
    });
    expect((await post('   ')).body.message).toBe('问题不能为空');
    expect((await post(42)).body.message).toBe('问题不能为空');
    expect((await post('字'.repeat(501))).body.message).toBe(
      '问题至多 500 字符'
    );
    // 恰好 500 字放行；首尾空白不计入长度，校验后也不随问题发给网关
    expect((await post(`  ${'字'.repeat(500)}  `)).status).toBe(200);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toBe('字'.repeat(500));
  });

  it('已启用：网关事件流原样作响应体，带防缓冲头，不进 JSON 信封', async () => {
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);
    const ask = jest
      .spyOn(gateway, 'ask')
      .mockImplementation(async () => Readable.from([SSE_TEXT]));

    const result = await createHttpRequest(app)
      .post(`${prefix}/knowledge/ask`)
      .send({ question: '部署步骤是什么' });

    expect(result.status).toBe(200);
    expect(String(result.headers['content-type'])).toContain(
      'text/event-stream'
    );
    expect(String(result.headers['x-accel-buffering'])).toBe('no');
    expect(String(result.headers['cache-control'])).toBe(
      'no-cache, no-transform'
    );
    expect(result.text).toBe(SSE_TEXT);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toBe('部署步骤是什么');
    expect(ask.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
  });

  it('限流先于参数校验：非法请求同样占额度，第 61 次 429 并带 Retry-After', async () => {
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);
    const ask = jest
      .spyOn(gateway, 'ask')
      .mockImplementation(async () => Readable.from([SSE_TEXT]));
    const client = createHttpRequest(app);
    const post = (body: object) =>
      client.post(`${prefix}/knowledge/ask`).send(body);

    for (let i = 0; i < 60; i++) {
      expect((await post({})).status).toBe(422);
    }
    const blocked = await post({ question: '合法的问题' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toMatch(/^请求过于频繁，请 \d+ 秒后再试$/);
    const retryAfter = Number(blocked.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(3590);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect(blocked.body.message).toBe(
      `请求过于频繁，请 ${retryAfter} 秒后再试`
    );
    // 被挡下的请求没有去建流
    expect(ask).not.toHaveBeenCalled();
  }, 20000);
});
