import { createHash } from 'node:crypto';
import {
  Provide,
  Scope,
  ScopeEnum,
  Inject,
  MidwayHttpError,
  HttpStatus,
} from '@midwayjs/core';
import type { ILogger } from '@midwayjs/core';
import { InjectEntityModel } from '@midwayjs/typeorm';
import { Repository } from 'typeorm';
import { Article } from '../entity/article';
import { ArticleTag } from '../entity/articleTag';
import {
  AI_NOT_CONFIGURED,
  AiGatewayService,
  type GatewayResult,
} from './ai-gateway.service';

/**
 * 知识库同步：让 AI 网关里的知识库与文章保持一致
 *
 * - 状态纯比较推导，不改任何文章写路径：未软删的文章，同步时间（kbSyncedAt）为空或
 *   早于 updatedAt 即待入库；已软删的行尚未确认移除即待移除。文章的任何写操作都由
 *   MySQL 的 ON UPDATE 推进 updatedAt，保存、置顶、改评论开关、浏览计数一视同仁；
 *   入库内容（连地址）的哈希没变，守卫命中后只推进同步时间，不重灌
 * - 写回一律显式 updatedAt = updatedAt：不钉住的话这次写回本身会把 updatedAt 推进到
 *   当前时间，文章写回后立刻重新变成待入库
 * - 失败分两类（ai-gateway.service）：这一篇自身的问题记到行上、不自动重试，内容再变
 *   才重新排队；服务级失败不动行，本轮立即结束，一个重试间隔后自动再跑
 * - 进程内单例、串行：入库是模型密集操作，不并发压网关；先清待移除再入库，按
 *   updatedAt 倒序，最近写的文章先可问。多实例部署会各跑一份
 */

/** 空闲轮询间隔：个人量级下是一条轻查询 */
const POLL_INTERVAL_MS = 5_000;
/** 服务级失败后的重试间隔：固定值而非指数退避——每分钟一个必然失败的请求不构成压力 */
const RETRY_DELAY_MS = 60_000;
/** 状态快照里失败列表的条数上限 */
const FAILURE_LIMIT = 50;

/**
 * 写回的乐观条件（两个占位都传读到行时的 updatedAt）：updatedAt 落在「读到行的那一刻」
 * 的这一区间内才写。updatedAt 是微秒精度的 timestamp(6)，驱动读成只有毫秒的 Date，
 * 无法原样写回比较，所以按毫秒区间匹配；入库期间文章又被保存过的话 updatedAt 已离开
 * 区间，这次写回不生效，文章仍是待同步，下一轮重做
 */
const SEEN_AT_WINDOW_SQL =
  'updatedAt > DATE_SUB(?, INTERVAL 1000 MICROSECOND) AND updatedAt < DATE_ADD(?, INTERVAL 1000 MICROSECOND)';

/**
 * 待移除的行（查询时须 withDeleted）：
 * - 已软删、从未尝试、没记失败：排一次空删除，为的是让它结算
 * - 在库过（哈希非空）的行只要软删就移除，带着入库失败记录也不例外——「行级失败
 *   不重试」只约束入库，旧版本还在库里就不能留。本次离开之后的移除失败会把同步
 *   时间记到当前版本，那样的行不再重试
 */
const PENDING_REMOVAL = `(
  (article.deletedAt IS NOT NULL AND article.kbSyncedAt IS NULL AND article.kbError IS NULL)
  OR (
    article.kbHash IS NOT NULL AND article.deletedAt IS NOT NULL
    AND (article.kbError IS NULL OR article.kbSyncedAt < article.updatedAt)
  )
)`;

/** 待入库：同步时间为空或早于 updatedAt（未软删由查询的默认过滤保证） */
const PENDING_INGEST =
  'article.kbSyncedAt IS NULL OR article.kbSyncedAt < article.updatedAt';

/** 不是待入库候选：同步时间非空且不早于 updatedAt */
const SETTLED =
  'article.kbSyncedAt IS NOT NULL AND article.kbSyncedAt >= article.updatedAt';

/** 文章在网关中的文档标识：标题可改、id 不变 */
export const docIdOf = (articleId: number): string => `article:${articleId}`;

/** 文章地址：随入库交给网关，模型据此列参考资料；未配置前台地址时不传 */
export function articleUrlOf(articleId: number): string | undefined {
  const base = process.env.BLOG_BASE_URL;
  return base ? `${base.replace(/\/+$/, '')}/article/${articleId}` : undefined;
}

/** 入库内容（地址 + 正文）的 SHA-256；哈希列宽即 hex 长度 */
export const hashText = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, ch => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });

/**
 * 入库正文：标题 +（有则加）标签行 + 原文原样。置顶、评论开关等不参与——它们变化时
 * 哈希不变，不重灌。头部按文章的存储格式拼，原文直接交给网关归一化
 */
export function buildIngestText(article: {
  title: string;
  tags: readonly string[];
  content: string;
  /** 1-markdown、2-富文本 */
  render: number;
}): { text: string; format: 'markdown' | 'html' } {
  const tagLine = article.tags.length ? `标签：${article.tags.join('、')}` : '';
  if (article.render === 2) {
    return {
      format: 'html',
      text: `<h1>${escapeHtml(article.title)}</h1>${
        tagLine ? `<p>${escapeHtml(tagLine)}</p>` : ''
      }${article.content}`,
    };
  }
  return {
    format: 'markdown',
    text: ['# ' + article.title, tagLine, '', article.content]
      .filter((line, index) => index !== 1 || line !== '')
      .join('\n'),
  };
}

export interface KbSyncStatus {
  enabled: boolean;
  /** 未软删文章的四态计数，之和等于未软删文章数 */
  counts: {
    synced: number;
    pending: number;
    failed: number;
    unsynced: number;
  };
  /** 正在同步的文章；空闲为 null */
  current: { articleId: number; title: string } | null;
  /** 服务级失败后的暂停：原因与距重试的秒数；null = 没在暂停 */
  paused: { reason: string; retryInSeconds: number } | null;
  failures: { articleId: number; title: string; error: string }[];
}

type SyncTarget = { articleId: number; title: string };

/** 写回值；undefined 表示不改这一列，null 是真的写空 */
type StatePatch = { hash?: string | null; error?: string | null };

// 单例：循环与「进行中 / 暂停」状态属于进程，后台接口读到的必须是跑循环的那个实例
//（缺省的请求作用域下每次请求都是新实例，状态永远是初始值）
@Provide()
@Scope(ScopeEnum.Singleton)
export class KbSyncService {
  @InjectEntityModel(Article)
  articleModel: Repository<Article>;

  @Inject()
  aiGateway: AiGatewayService;

  @Inject()
  logger: ILogger;

  private looping: Promise<void> | null = null;
  private current: SyncTarget | null = null;
  /** 服务级失败后的暂停：until 之前不向网关发请求；null = 没在暂停 */
  private paused: { reason: string; until: number } | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  get enabled(): boolean {
    return this.aiGateway.enabled;
  }

  /** 启动 / 唤起循环：已在跑或处于暂停期则无操作（暂停期到点自动再跑） */
  start(): void {
    if (this.looping || this.isPaused() || !this.enabled) return;
    this.clearTimers();
    this.looping = this.runLoop().finally(() => {
      this.looping = null;
      this.current = null;
    });
  }

  /** 测试辅助：等在途的一轮循环结束（不含等在定时器里的轮询与重试） */
  idle(): Promise<void> {
    return this.looping ?? Promise.resolve();
  }

  /** 测试辅助：清掉等待中的轮询与重试、清暂停态；在途的一轮跑完为止 */
  reset(): void {
    this.clearTimers();
    this.paused = null;
  }

  async status(): Promise<KbSyncStatus> {
    const enabled = this.enabled;
    const zero = { synced: 0, pending: 0, failed: 0, unsynced: 0 };
    if (!enabled) {
      return {
        enabled,
        counts: zero,
        current: null,
        paused: null,
        failures: [],
      };
    }
    const agg = await this.articleModel
      .createQueryBuilder('article')
      .select(
        `COALESCE(SUM(CASE WHEN ${SETTLED} AND article.kbError IS NULL AND article.kbHash IS NOT NULL THEN 1 ELSE 0 END), 0)`,
        'synced'
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN ${PENDING_INGEST} THEN 1 ELSE 0 END), 0)`,
        'pending'
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN ${SETTLED} AND article.kbError IS NOT NULL THEN 1 ELSE 0 END), 0)`,
        'failed'
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN ${SETTLED} AND article.kbError IS NULL AND article.kbHash IS NULL THEN 1 ELSE 0 END), 0)`,
        'unsynced'
      )
      .getRawOne<{
        synced: string;
        pending: string;
        failed: string;
        unsynced: string;
      }>();
    // 失败列表不按收录范围过滤：软删后移除失败的行，文档还留在库里，最需要被看见
    const failures = await this.articleModel
      .createQueryBuilder('article')
      .withDeleted()
      .select(['article.id', 'article.title', 'article.kbError'])
      .where('article.kbError IS NOT NULL')
      .orderBy('article.updatedAt', 'DESC')
      .limit(FAILURE_LIMIT)
      .getMany();
    return {
      enabled,
      // 聚合值经驱动回传是字符串
      counts: {
        synced: Number(agg.synced),
        pending: Number(agg.pending),
        failed: Number(agg.failed),
        unsynced: Number(agg.unsynced),
      },
      current: this.current,
      paused:
        this.isPaused() && this.paused
          ? {
              reason: this.paused.reason,
              retryInSeconds: Math.ceil(
                (this.paused.until - Date.now()) / 1000
              ),
            }
          : null,
      failures: failures.map(row => ({
        articleId: row.id,
        title: row.title,
        error: row.kbError ?? '',
      })),
    };
  }

  /** 全量重灌：未软删的文章重新排队（清哈希以绕过守卫、强制重导），返回行数 */
  async rebuild(): Promise<number> {
    this.requireEnabled();
    return this.requeue('deletedAt IS NULL', true);
  }

  /** 重试失败：带失败原因的行重新排队，返回行数 */
  async retryFailures(): Promise<number> {
    this.requireEnabled();
    return this.requeue('kbError IS NOT NULL', false);
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new MidwayHttpError(
        AI_NOT_CONFIGURED,
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
  }

  /**
   * 清三列让行重新成为候选，写完即唤起循环，不等下一个轮询周期；暂停期内由重试
   * 定时器到点接手。走原生 SQL 的原因见 writeBack
   */
  private async requeue(where: string, clearsHash: boolean): Promise<number> {
    // 驱动对 UPDATE 返回的是结果头对象，不是行数组
    const result = (await this.articleModel.query(
      `UPDATE article SET kbSyncedAt = NULL, kbError = NULL${
        clearsHash ? ', kbHash = NULL' : ''
      }, updatedAt = updatedAt WHERE ${where}`
    )) as { affectedRows: number };
    this.start();
    return result.affectedRows;
  }

  /**
   * 写回三列。同步时间取 updatedAt 当前值（列对列，不经 Date）：调用方已用乐观条件
   * 确认它还是读到行时的那一刻。返回是否命中
   *
   * 走原生 SQL 而不是 QueryBuilder：实体的 updatedAt 是 update: false（见 article.ts），
   * QueryBuilder 的 set 会把这一列整个滤掉，写回就钉不住 updatedAt——行值一变，列上的
   * ON UPDATE 就把它推进，文章永远待同步
   */
  private async writeBack(
    articleId: number,
    seenAt: Date,
    patch: StatePatch
  ): Promise<boolean> {
    const sets: string[] = ['kbSyncedAt = updatedAt', 'updatedAt = updatedAt'];
    const values: (string | number | Date)[] = [];
    if ('hash' in patch) {
      if (patch.hash === null) {
        sets.push('kbHash = NULL');
      } else {
        sets.push('kbHash = ?');
        values.push(patch.hash);
      }
    }
    if ('error' in patch) {
      if (patch.error === null) {
        sets.push('kbError = NULL');
      } else {
        sets.push('kbError = ?');
        values.push(patch.error);
      }
    }
    values.push(articleId, seenAt, seenAt);
    // 驱动对 UPDATE 返回的是结果头对象，不是行数组
    const result = (await this.articleModel.query(
      `UPDATE article SET ${sets.join(', ')} WHERE id = ? AND ${SEEN_AT_WINDOW_SQL}`,
      values
    )) as { affectedRows: number };
    return result.affectedRows > 0;
  }

  /** 处理一条候选；'paused' 时循环须结束 */
  private async tick(): Promise<'worked' | 'paused' | 'empty'> {
    // 先清待移除，再入库
    const doomed = await this.articleModel
      .createQueryBuilder('article')
      .withDeleted()
      .select(['article.id', 'article.title', 'article.updatedAt'])
      .where(PENDING_REMOVAL)
      .limit(1)
      .getOne();
    if (doomed) {
      this.current = { articleId: doomed.id, title: doomed.title };
      const result = await this.aiGateway.remove(docIdOf(doomed.id));
      if (result.kind === 'unavailable') {
        this.pause(result.message);
        return 'paused';
      }
      // 失败也把同步时间记到尝试的版本（与入库失败同一约定），让它退出候选、等重试失败
      await this.writeBack(
        doomed.id,
        doomed.updatedAt,
        result.kind === 'ok'
          ? { hash: null, error: null }
          : { error: result.message }
      );
      return 'worked';
    }

    const row = await this.articleModel
      .createQueryBuilder('article')
      .select([
        'article.id',
        'article.title',
        'article.render',
        'article.kbHash',
        'article.updatedAt',
      ])
      // 正文列默认不选出
      .addSelect('article.content')
      .where(PENDING_INGEST)
      .orderBy('article.updatedAt', 'DESC')
      .limit(1)
      .getOne();
    if (!row) return 'empty';

    this.current = { articleId: row.id, title: row.title };
    const tags = await this.articleModel
      .createQueryBuilder('article')
      .relation(Article, 'tags')
      .of(row.id)
      .loadMany<ArticleTag>();
    const { text, format } = buildIngestText({
      title: row.title,
      tags: tags.map(tag => tag.title),
      content: row.content,
      render: row.render,
    });
    const url = articleUrlOf(row.id);
    const hash = hashText(`${url ?? ''}\n${text}`);
    let result: GatewayResult = { kind: 'ok' };
    // 内容没变（只改了置顶、评论开关等，或被浏览计数推进了 updatedAt）：不重灌，只推进同步时间
    if (hash !== row.kbHash) {
      result = await this.aiGateway.ingest({
        docId: docIdOf(row.id),
        title: row.title,
        text,
        url,
        format,
      });
    }
    if (result.kind === 'unavailable') {
      this.pause(result.message);
      return 'paused';
    }
    await this.writeBack(
      row.id,
      row.updatedAt,
      result.kind === 'ok' ? { hash, error: null } : { error: result.message }
    );
    return 'worked';
  }

  private async runLoop(): Promise<void> {
    for (;;) {
      if (!this.enabled) return;
      try {
        const outcome = await this.tick();
        if (outcome === 'paused') return;
        if (outcome === 'empty') {
          this.pollTimer = setTimeout(() => this.start(), POLL_INTERVAL_MS);
          return;
        }
      } catch (err) {
        // 写库失败等意外：同样按服务级收口，免得紧循环刷日志
        this.pause(err instanceof Error ? err.message : String(err));
        return;
      }
    }
  }

  private isPaused(): boolean {
    return this.paused !== null && Date.now() < this.paused.until;
  }

  /** 服务级失败：不动行，本轮结束，一个重试间隔后自动再跑 */
  private pause(reason: string): void {
    this.paused = { reason, until: Date.now() + RETRY_DELAY_MS };
    this.logger.warn(`[kb-sync] 服务级失败，本轮结束，稍后自动重试：${reason}`);
    this.clearTimers();
    this.retryTimer = setTimeout(() => this.onRetryDue(), RETRY_DELAY_MS);
  }

  /**
   * 暂停期到点。定时器按事件循环每轮缓存的计时，可能比 Date.now() 早到不到 1 毫秒：
   * 这时直接起跑会被「还在暂停期」挡回去，而手上已经没有定时器，循环就永久停在
   * 暂停态（文章保存不会唤起循环，只有重启或手动重灌能救）。略早到就按剩余时间再排一次
   */
  private onRetryDue(): void {
    this.retryTimer = null;
    if (this.paused && Date.now() < this.paused.until) {
      this.retryTimer = setTimeout(
        () => this.onRetryDue(),
        this.paused.until - Date.now()
      );
      return;
    }
    this.start();
  }

  private clearTimers(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pollTimer = null;
    this.retryTimer = null;
  }
}
