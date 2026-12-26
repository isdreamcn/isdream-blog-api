import {
  AI_NOT_CONFIGURED,
  AiGatewayService,
  classifyGatewayResponse,
  describeCallError,
  describeGatewayFailure,
} from '../../src/service/ai-gateway.service';

const AI_ENV_KEYS = [
  'AI_API_BASE_URL',
  'AI_API_CLIENT_ID',
  'AI_API_CLIENT_SECRET',
];

describe('ai-gateway：网关响应归类', () => {
  it('2xx 归 ok', () => {
    expect(classifyGatewayResponse(200, { doc_id: 'article:1' })).toBe('ok');
    expect(classifyGatewayResponse(204, null)).toBe('ok');
  });

  it('网关自己的 BAD_REQUEST / OVERSIZE 是这一篇的问题', () => {
    expect(
      classifyGatewayResponse(400, { error: { code: 'BAD_REQUEST' } })
    ).toBe('rejected');
    expect(classifyGatewayResponse(413, { error: { code: 'OVERSIZE' } })).toBe(
      'rejected'
    );
  });

  it('网关的其余错误码是服务级', () => {
    for (const [status, code] of [
      [401, 'BAD_TOKEN'],
      [403, 'SCOPE_DENIED'],
      [404, 'MODEL_NOT_FOUND'],
      [429, 'QUOTA_EXCEEDED'],
      [502, 'UPSTREAM_UNAVAILABLE'],
      [500, 'INTERNAL'],
    ] as const) {
      expect(classifyGatewayResponse(status, { error: { code } })).toBe(
        'unavailable'
      );
    }
  });

  it('上游错误原样透传：400 / 413 / 422 才是针对这一篇的', () => {
    const upstream = { error: { code: 'invalid_parameter' } };
    expect(classifyGatewayResponse(400, upstream)).toBe('rejected');
    expect(classifyGatewayResponse(413, upstream)).toBe('rejected');
    expect(classifyGatewayResponse(422, upstream)).toBe('rejected');
    expect(classifyGatewayResponse(401, upstream)).toBe('unavailable');
    expect(classifyGatewayResponse(429, 'rate limited')).toBe('unavailable');
    expect(classifyGatewayResponse(502, '<html>bad gateway</html>')).toBe(
      'unavailable'
    );
  });
});

describe('ai-gateway：失败文案', () => {
  it('HTTP 状态 + message + X-Request-Id', () => {
    expect(
      describeGatewayFailure(
        429,
        { error: { code: 'QUOTA_EXCEEDED', message: '限额已用完' } },
        'req-1'
      )
    ).toBe('HTTP 429 · 限额已用完 · X-Request-Id req-1');
  });

  it('百炼形态的文案在顶层 message', () => {
    expect(describeGatewayFailure(400, { message: '参数不合法' })).toBe(
      'HTTP 400 · 参数不合法'
    );
  });

  it('没有文案与请求 id 时只剩状态；超长截断到列宽', () => {
    expect(describeGatewayFailure(502, '<html>', null)).toBe('HTTP 502');
    expect(
      describeGatewayFailure(500, { error: { message: 'x'.repeat(1000) } })
    ).toHaveLength(500);
  });

  it('超时给中文并附读超时时长', () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    expect(describeCallError(timeout, 300_000)).toBe(
      '网关响应超时（读超时 300s）'
    );
    expect(describeCallError(timeout)).toBe('网关响应超时');
  });

  it('其余错误取 message，非错误值转字符串', () => {
    expect(describeCallError(new Error('领牌失败 HTTP 401'))).toBe(
      '领牌失败 HTTP 401'
    );
    expect(describeCallError('boom')).toBe('boom');
  });
});

describe('ai-gateway：服务', () => {
  const saved = AI_ENV_KEYS.map(key => [key, process.env[key]] as const);

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    jest.restoreAllMocks();
  });

  it('env 不齐备即未启用：三个方法都抛 503，不发请求', async () => {
    // 本机若配了真凭证，用例不能打到真网关
    for (const key of AI_ENV_KEYS) delete process.env[key];
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const service = new AiGatewayService();

    expect(service.enabled).toBe(false);
    const doc = {
      docId: 'article:1',
      title: '标题',
      text: '正文',
      format: 'markdown' as const,
    };
    await expect(service.ingest(doc)).rejects.toMatchObject({
      status: 503,
      message: AI_NOT_CONFIGURED,
    });
    await expect(service.remove('article:1')).rejects.toMatchObject({
      status: 503,
      message: AI_NOT_CONFIGURED,
    });
    await expect(service.ask('问题')).rejects.toMatchObject({
      status: 503,
      message: AI_NOT_CONFIGURED,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('三项齐备才启用', () => {
    for (const key of AI_ENV_KEYS) delete process.env[key];
    const service = new AiGatewayService();
    process.env.AI_API_BASE_URL = 'http://ai-api.test';
    process.env.AI_API_CLIENT_ID = 'blog';
    expect(service.enabled).toBe(false);
    process.env.AI_API_CLIENT_SECRET = 'secret';
    expect(service.enabled).toBe(true);
  });
});
