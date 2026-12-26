import { createApp, close } from '@midwayjs/mock';
import { Framework } from '@midwayjs/koa';
import {
  KbSyncService,
  articleUrlOf,
  buildIngestText,
  docIdOf,
  hashText,
} from '../../src/service/kb-sync.service';
import {
  AI_NOT_CONFIGURED,
  AiGatewayService,
} from '../../src/service/ai-gateway.service';

describe('kb-sync：入库正文', () => {
  it('markdown 文章：标题行 + 原文', () => {
    expect(
      buildIngestText({
        title: '部署步骤',
        tags: [],
        content: '正文',
        render: 1,
      })
    ).toEqual({ format: 'markdown', text: '# 部署步骤\n\n正文' });
  });

  it('有标签时加一行标签，按顿号连接', () => {
    expect(
      buildIngestText({
        title: '部署步骤',
        tags: ['运维', 'Docker'],
        content: '正文',
        render: 1,
      }).text
    ).toBe('# 部署步骤\n标签：运维、Docker\n\n正文');
  });

  it('富文本文章：头部用 HTML 并转义，原文原样', () => {
    expect(
      buildIngestText({
        title: 'a<b> & "c"',
        tags: ['运维'],
        content: '<p>正文</p>',
        render: 2,
      })
    ).toEqual({
      format: 'html',
      text: '<h1>a&lt;b&gt; &amp; &quot;c&quot;</h1><p>标签：运维</p><p>正文</p>',
    });
  });
});

describe('kb-sync：标识、地址与哈希', () => {
  const savedBaseUrl = process.env.BLOG_BASE_URL;

  afterEach(() => {
    if (savedBaseUrl === undefined) {
      delete process.env.BLOG_BASE_URL;
    } else {
      process.env.BLOG_BASE_URL = savedBaseUrl;
    }
  });

  it('文档标识按文章 id', () => {
    expect(docIdOf(42)).toBe('article:42');
  });

  it('文章地址取前台地址（去尾斜杠）拼 id；未配置则不传', () => {
    process.env.BLOG_BASE_URL = 'https://blog.example/';
    expect(articleUrlOf(42)).toBe('https://blog.example/article/42');
    delete process.env.BLOG_BASE_URL;
    expect(articleUrlOf(42)).toBeUndefined();
  });

  it('哈希是 64 位十六进制且确定', () => {
    expect(hashText('正文')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashText('正文')).toBe(hashText('正文'));
    expect(hashText('正文')).not.toBe(hashText('正文2'));
  });
});

// 连本地 MySQL（同冒烟测试）。只创建并清理标题带 TEST_PREFIX 的自建文章；
// 不调用 rebuild / retryFailures 的已启用分支——它们会重置全表
describe('kb-sync：同步状态机', () => {
  const TEST_PREFIX = '[kb-sync 测试]';
  let app: Awaited<ReturnType<typeof createApp>>;
  let kbSync: KbSyncService;
  let gateway: AiGatewayService;
  let ingest: jest.SpyInstance;
  let remove: jest.SpyInstance;

  const repo = () => kbSync.articleModel;

  /** 跑一轮同步，等在途的循环结束 */
  const sync = async () => {
    kbSync.start();
    await kbSync.idle();
  };

  /** 每条用例只断言自己的增量，前面用例失败不至于让后面的计数连锁错位 */
  const calls = () => ({
    ingest: ingest.mock.calls.length,
    remove: remove.mock.calls.length,
  });

  /** 同生产的 updateArticle：以普通对象做部分保存 */
  const edit = (patch: { title?: string; content?: string }) =>
    repo().save({ id, ...patch });

  const createArticle = async (suffix: string) => {
    const model = repo();
    const article = await model.save(
      model.create({
        title: `${TEST_PREFIX}${suffix}`,
        content: '测试正文',
        text: '测试正文',
        render: 1,
        tags: [],
      })
    );
    return article.id;
  };

  /** 库内状态原文：时间比较在 SQL 里做，微秒级精确 */
  const stateOf = async (articleId: number) => {
    const rows: Record<string, unknown>[] = await repo().query(
      `SELECT kbSyncedAt = updatedAt AS settledExactly,
              kbSyncedAt < updatedAt AS behind,
              DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s.%f') AS updatedAtRaw,
              kbHash, kbError
       FROM article WHERE id = ?`,
      [articleId]
    );
    // 驱动把 BIGINT 回传为字符串，统一成 number 便于断言
    return {
      settledExactly: Number(rows[0].settledExactly),
      behind: Number(rows[0].behind),
      updatedAtRaw: rows[0].updatedAtRaw as string,
      kbHash: rows[0].kbHash as string | null,
      kbError: rows[0].kbError as string | null,
    };
  };

  beforeAll(async () => {
    app = await createApp<Framework>();
    kbSync = await app.getApplicationContext().getAsync(KbSyncService);
    gateway = await app.getApplicationContext().getAsync(AiGatewayService);
    ingest = jest.spyOn(gateway, 'ingest').mockResolvedValue({ kind: 'ok' });
    remove = jest.spyOn(gateway, 'remove').mockResolvedValue({ kind: 'ok' });
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);
    process.env.BLOG_BASE_URL = 'https://blog.example';
  });

  afterAll(async () => {
    await repo().query('DELETE FROM article WHERE title LIKE ?', [
      `${TEST_PREFIX}%`,
    ]);
    kbSync.reset();
    jest.restoreAllMocks();
    await close(app);
  });

  let id: number;
  let updatedAtBefore: string;

  it('新文章自动入库；写回后同步时间与 updatedAt 微秒级一致、updatedAt 未被推进', async () => {
    const before = calls();
    id = await createArticle('生命周期');
    updatedAtBefore = (await stateOf(id)).updatedAtRaw;
    expect(await stateOf(id)).toMatchObject({
      settledExactly: 0,
      kbHash: null,
    });

    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    const text = `# ${TEST_PREFIX}生命周期\n\n测试正文`;
    expect(ingest).toHaveBeenLastCalledWith({
      docId: `article:${id}`,
      title: `${TEST_PREFIX}生命周期`,
      text,
      url: `https://blog.example/article/${id}`,
      format: 'markdown',
    });
    const state = await stateOf(id);
    expect(state.settledExactly).toBe(1);
    expect(state.updatedAtRaw).toBe(updatedAtBefore);
    expect(state.kbHash).toBe(
      hashText(`https://blog.example/article/${id}\n${text}`)
    );
    expect(state.kbError).toBeNull();
  });

  it('内容没变、只有 updatedAt 被推进（如浏览计数）：哈希守卫命中，不重灌，只推进同步时间', async () => {
    const before = calls();
    // 原生 UPDATE 触发列上的 ON UPDATE，模拟不改正文的写入
    await repo().query('UPDATE article SET views = views + 1 WHERE id = ?', [
      id,
    ]);
    expect((await stateOf(id)).behind).toBe(1);

    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest);
    expect((await stateOf(id)).settledExactly).toBe(1);
  });

  it('地址变了也重导：哈希把地址算在内，内容没变也拦不住', async () => {
    const before = calls();
    // 先让文章成为待同步；已入库的文章不会被循环取到
    await repo().query('UPDATE article SET views = views + 1 WHERE id = ?', [
      id,
    ]);
    process.env.BLOG_BASE_URL = 'https://blog.moved.example';
    await sync();
    process.env.BLOG_BASE_URL = 'https://blog.example';

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect(ingest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: `https://blog.moved.example/article/${id}`,
      })
    );
    expect((await stateOf(id)).settledExactly).toBe(1);
  });

  it('修改标题后重新入库', async () => {
    const before = calls();
    await edit({ title: `${TEST_PREFIX}改过的标题` });
    expect((await stateOf(id)).behind).toBe(1);

    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect(ingest).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: `${TEST_PREFIX}改过的标题` })
    );
    expect((await stateOf(id)).settledExactly).toBe(1);
  });

  it('同一秒内连续保存两次，每次都重新入库：updatedAt 微秒级且严格递增', async () => {
    const before = calls();
    await edit({ title: `${TEST_PREFIX}连续一` });
    const first = (await stateOf(id)).updatedAtRaw;
    await sync();
    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);

    await edit({ title: `${TEST_PREFIX}连续二` });
    const second = (await stateOf(id)).updatedAtRaw;
    // 不再被截到整秒，同秒内再次保存也不会回退——否则第二次保存会被判成已同步
    expect(first.endsWith('000000')).toBe(false);
    expect(second > first).toBe(true);
    expect((await stateOf(id)).behind).toBe(1);
    await sync();
    expect(ingest).toHaveBeenCalledTimes(before.ingest + 2);
    expect(ingest).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: `${TEST_PREFIX}连续二` })
    );

    // repository.update() 这条路同样交给列定义，不再被截断
    await repo().update(id, { title: `${TEST_PREFIX}连续三` });
    const third = (await stateOf(id)).updatedAtRaw;
    expect(third > second).toBe(true);
    await sync();
    expect(ingest).toHaveBeenCalledTimes(before.ingest + 3);
    expect((await stateOf(id)).settledExactly).toBe(1);
  });

  it('文档级失败记到行上、不自动重试，在库的旧版本哈希保留', async () => {
    const before = calls();
    const hashBefore = (await stateOf(id)).kbHash;
    ingest.mockResolvedValue({
      kind: 'rejected',
      message: 'HTTP 400 · 正文非法',
    });
    await edit({ content: '会失败的新正文' });

    await sync();
    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect(await stateOf(id)).toMatchObject({
      settledExactly: 1,
      kbHash: hashBefore,
      kbError: 'HTTP 400 · 正文非法',
    });
    const status = await kbSync.status();
    expect(status.failures).toContainEqual({
      articleId: id,
      title: `${TEST_PREFIX}连续三`,
      error: 'HTTP 400 · 正文非法',
    });
    expect(status.counts.failed).toBeGreaterThanOrEqual(1);
  });

  it('重试失败：带失败原因的行重新排队并再次处理（不动其余行）', async () => {
    const before = calls();
    const pendingBefore = (await kbSync.status()).counts;
    // 上一条用例留下的 rejected 仍在：再次处理仍是文档级失败，便于断言它确实被重新取到
    const requeued = await kbSync.retryFailures();
    await kbSync.idle();

    expect(requeued).toBeGreaterThanOrEqual(1);
    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect(await stateOf(id)).toMatchObject({
      settledExactly: 1,
      kbError: 'HTTP 400 · 正文非法',
    });
    // 只清失败原因与同步时间：在库的哈希不动，未失败的行不受影响
    const pendingAfter = (await kbSync.status()).counts;
    expect(pendingAfter.unsynced).toBe(pendingBefore.unsynced);
  });

  it('内容再变后重新排队，成功即清掉失败原因', async () => {
    const before = calls();
    ingest.mockResolvedValue({ kind: 'ok' });
    await edit({ content: '修好的正文' });

    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect((await stateOf(id)).kbError).toBeNull();
  });

  it('软删后自动移除，移除成功即哈希置空', async () => {
    const before = calls();
    await repo().softDelete(id);

    await sync();
    await sync();

    expect(remove).toHaveBeenCalledTimes(before.remove + 1);
    expect(remove).toHaveBeenLastCalledWith(`article:${id}`);
    expect(await stateOf(id)).toMatchObject({
      settledExactly: 1,
      kbHash: null,
      kbError: null,
    });
  });

  it('存量态（同步时间 = updatedAt、哈希为空）不自动入库', async () => {
    const before = calls();
    const unsyncedBefore = (await kbSync.status()).counts.unsynced;
    const legacyId = await createArticle('存量');
    await repo().query(
      'UPDATE article SET kbSyncedAt = updatedAt, updatedAt = updatedAt WHERE id = ?',
      [legacyId]
    );

    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest);
    expect((await kbSync.status()).counts.unsynced).toBe(unsyncedBefore + 1);
    await repo().delete(legacyId);
  });

  it('未启用：批量操作抛 503，start 不启动，status 抄报未启用', async () => {
    const before = calls();
    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(false);

    await expect(kbSync.rebuild()).rejects.toMatchObject({
      status: 503,
      message: AI_NOT_CONFIGURED,
    });
    await expect(kbSync.retryFailures()).rejects.toMatchObject({
      status: 503,
      message: AI_NOT_CONFIGURED,
    });
    await sync();
    expect(calls()).toEqual(before);
    expect(await kbSync.status()).toEqual({
      enabled: false,
      counts: { synced: 0, pending: 0, failed: 0, unsynced: 0 },
      current: null,
      paused: null,
      failures: [],
    });

    jest.spyOn(gateway, 'enabled', 'get').mockReturnValue(true);
  });

  // 放在最后：用例结束后服务停在暂停态
  it('服务级失败：不动行、进入暂停，暂停期内不再向网关发请求', async () => {
    const before = calls();
    ingest.mockResolvedValue({
      kind: 'unavailable',
      message: '网关响应超时',
    });
    const unavailableId = await createArticle('网关不可用');

    await sync();
    await sync();

    expect(ingest).toHaveBeenCalledTimes(before.ingest + 1);
    expect((await stateOf(unavailableId)).settledExactly).toBe(0);
    const { paused } = await kbSync.status();
    expect(paused.reason).toBe('网关响应超时');
    expect(paused.retryInSeconds).toBeGreaterThan(50);
    expect(paused.retryInSeconds).toBeLessThanOrEqual(60);
  });
});
