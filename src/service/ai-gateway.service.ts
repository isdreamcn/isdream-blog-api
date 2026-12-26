import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  Provide,
  Scope,
  ScopeEnum,
  MidwayHttpError,
  HttpStatus,
} from '@midwayjs/core';
import { createTokenFetcher } from 'isdream-oauth/server';
import type { TokenFetcher } from 'isdream-oauth/server';

/**
 * AI 网关（isdream-ai-api）客户端：知识库入库 / 移除与问答流
 *
 * 机器客户端（client_credentials，scope ai:knowledge）注册于 account-api，凭证
 * 只在本服务端持有。领牌用 isdream-oauth 的 createTokenFetcher（令牌缓存与并发
 * single-flight 内置）；resource 为 https://ai-api，与 media 的令牌不共用（一个
 * 令牌只绑定一个 resource）。网关的知识库按客户端隔离，一个客户端就是一个库。
 *
 * 失败分两类：rejected 是这一篇文档自身的问题（网关 BAD_REQUEST / OVERSIZE、
 * 上游 400 / 413 / 422），调用方记行、不重试；unavailable 是服务级（领牌失败、
 * 网络错误与超时、网关自身的其他错误、上游 401 / 403 / 404 / 429 / 5xx），调用方
 * 暂停后重试。
 */

/** 入库是同步长请求：每个片段一次模型调用、每张图一次视觉转录 */
const INGEST_TIMEOUT_MS = 5 * 60_000;
const REMOVE_TIMEOUT_MS = 30_000;
/** 失败原因落库的长度上限（与 article.kbError 列宽一致） */
const ERROR_MAX_CHARS = 500;
/** 归属头 X-Owner-Id：网关按它细分用量 */
const SYNC_OWNER = 'blog:sync';
const ASK_OWNER = 'blog:reader';

/** 未启用时对外统一抛的错误（问答接口与同步的批量操作共用同一句提示） */
export const AI_NOT_CONFIGURED =
  '知识库未启用：须配置 AI_API_BASE_URL / AI_API_CLIENT_ID / AI_API_CLIENT_SECRET';

/** ai-api 自身的错误码（见其 INTEGRATION.md）。它的 /v1 错误体与 OpenAI 同形，靠 code
 *  区分：上游渠道透传的 error.code 不会是这些值 */
const GATEWAY_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'BAD_TOKEN',
  'SCOPE_DENIED',
  'NOT_FOUND',
  'MODEL_NOT_FOUND',
  'REBUILD_JOB_RUNNING',
  'COLLECTION_IN_USE',
  'OVERSIZE',
  'QUOTA_EXCEEDED',
  'UPSTREAM_UNAVAILABLE',
  'KB_MODEL_MISMATCH',
  'IMG_STORE_OUTDATED',
  'INTERNAL',
]);
/** 其中针对这一篇文档的：请求非法、正文超限 */
const DOC_LEVEL_CODES = new Set(['BAD_REQUEST', 'OVERSIZE']);

export type GatewayVerdict = 'ok' | 'rejected' | 'unavailable';

export type GatewayResult =
  { kind: 'ok' } | { kind: 'rejected' | 'unavailable'; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const gatewayCodeOf = (body: unknown): string | null => {
  const code =
    isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
  return typeof code === 'string' && GATEWAY_ERROR_CODES.has(code)
    ? code
    : null;
};

/** 错误体里的可读文案：网关与 OpenAI 形态的上游在 error.message，百炼在顶层 message */
const messageOf = (body: unknown): string => {
  if (!isRecord(body)) return '';
  if (isRecord(body.error) && typeof body.error.message === 'string') {
    return body.error.message;
  }
  return typeof body.message === 'string' ? body.message : '';
};

/**
 * 网关响应 → 归类。网关自己的 BAD_REQUEST / OVERSIZE 是这一篇的问题，其余网关
 * 错误是服务级（scope、映射、限额、上游不可达）；上游错误原样透传，其
 * 400 / 413 / 422 才是针对这一篇的
 */
export function classifyGatewayResponse(
  status: number,
  body: unknown
): GatewayVerdict {
  if (status < 400) return 'ok';
  const code = gatewayCodeOf(body);
  if (code !== null)
    return DOC_LEVEL_CODES.has(code) ? 'rejected' : 'unavailable';
  return status === 400 || status === 413 || status === 422
    ? 'rejected'
    : 'unavailable';
}

/** 失败原因的一行文案：HTTP 状态 + message + X-Request-Id，截断到列宽 */
export function describeGatewayFailure(
  status: number,
  body: unknown,
  requestId?: string | null
): string {
  const message = messageOf(body);
  return [
    `HTTP ${status}`,
    ...(message ? [message] : []),
    ...(requestId ? [`X-Request-Id ${requestId}`] : []),
  ]
    .join(' · ')
    .slice(0, ERROR_MAX_CHARS);
}

/** 没拿到响应的原因：超时给中文（附读超时时长），其余取错误消息（领牌失败、网络错误） */
export function describeCallError(err: unknown, timeoutMs?: number): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name !== 'TimeoutError') return err.message;
  return timeoutMs
    ? `网关响应超时（读超时 ${timeoutMs / 1000}s）`
    : '网关响应超时';
}

/** 读出响应体：能解析成 JSON 就是它，否则是原文（截断，防超长错误页进日志与列） */
async function readBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, ERROR_MAX_CHARS);
  }
}

export interface IngestDoc {
  /** 库内唯一；同一标识重复导入即整体替换 */
  docId: string;
  title: string;
  text: string;
  /** 文章地址：网关把它紧跟标题拼进问答提示词，模型据此写参考链接 */
  url?: string;
  format: 'markdown' | 'html';
}

interface CallInit {
  method: 'POST' | 'DELETE';
  /** 相对 /v1 的路径 */
  path: string;
  body?: unknown;
  ownerId: string;
  /** 没有外部中止信号时的读超时 */
  timeoutMs?: number;
  signal?: AbortSignal;
}

// 单例：领牌客户端的令牌缓存要跨请求复用（缺省的请求作用域下每次问答都会重新领牌）
@Provide()
@Scope(ScopeEnum.Singleton)
export class AiGatewayService {
  // 领牌客户端惰性单例（令牌缓存与并发 single-flight 由 createTokenFetcher 内置）
  private fetcher: TokenFetcher | null = null;

  /** env 三项齐备才启用 */
  get enabled(): boolean {
    return Boolean(
      process.env.AI_API_BASE_URL &&
      process.env.AI_API_CLIENT_ID &&
      process.env.AI_API_CLIENT_SECRET
    );
  }

  private get tokenFetcher(): TokenFetcher {
    if (!this.fetcher) {
      this.fetcher = createTokenFetcher({
        // 与 media 同为 account-api 的领牌端点，未单独配置时沿用
        tokenEndpoint:
          process.env.AI_API_TOKEN_URL || process.env.MEDIA_TOKEN_URL,
        clientId: process.env.AI_API_CLIENT_ID,
        clientSecret: process.env.AI_API_CLIENT_SECRET,
        resource: 'https://ai-api',
        scope: 'ai:knowledge',
      });
    }
    return this.fetcher;
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new MidwayHttpError(
        AI_NOT_CONFIGURED,
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
  }

  /** 领牌 + 调网关 /v1。领牌失败与网络错误原样上抛，由调用方按场景归类 */
  private async call(init: CallInit): Promise<Response> {
    const token = await this.tokenFetcher.getToken();
    const baseUrl = process.env.AI_API_BASE_URL.replace(/\/+$/, '');
    return fetch(`${baseUrl}/v1${init.path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Owner-Id': init.ownerId,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal ?? AbortSignal.timeout(init.timeoutMs),
    });
  }

  /** 入库与移除共用的调用与归类：按响应归类，没拿到响应一律服务级 */
  private async sync(
    init: CallInit,
    timeoutMs: number
  ): Promise<GatewayResult> {
    this.requireEnabled();
    let res: Response;
    let body: unknown;
    try {
      res = await this.call({ ...init, timeoutMs });
      body = await readBody(res);
    } catch (err) {
      return {
        kind: 'unavailable',
        message: describeCallError(err, timeoutMs),
      };
    }
    const verdict = classifyGatewayResponse(res.status, body);
    if (verdict === 'ok') return { kind: 'ok' };
    return {
      kind: verdict,
      message: describeGatewayFailure(
        res.status,
        body,
        res.headers.get('x-request-id')
      ),
    };
  }

  /** 入库（同步长请求）。领牌失败、网络错误与超时归 unavailable；网关失败不丢旧索引 */
  ingest(doc: IngestDoc): Promise<GatewayResult> {
    return this.sync(
      {
        method: 'POST',
        path: '/kb/ingest',
        body: {
          doc_id: doc.docId,
          title: doc.title,
          text: doc.text,
          url: doc.url,
          format: doc.format,
        },
        ownerId: SYNC_OWNER,
      },
      INGEST_TIMEOUT_MS
    );
  }

  /** 移除文档（网关幂等：文档不存在同样成功） */
  remove(docId: string): Promise<GatewayResult> {
    return this.sync(
      {
        method: 'DELETE',
        path: `/kb/${encodeURIComponent(docId)}`,
        ownerId: SYNC_OWNER,
      },
      REMOVE_TIMEOUT_MS
    );
  }

  /**
   * 问答流：返回网关的 SSE 事件流（未读，调用方直接作响应体透传）。建立流之前
   * 的失败抛 503；signal 中止即中止发往网关的请求
   */
  async ask(question: string, signal?: AbortSignal): Promise<Readable> {
    this.requireEnabled();
    let res: Response;
    try {
      res = await this.call({
        method: 'POST',
        path: '/chat/completions',
        body: {
          model: 'kb',
          messages: [{ role: 'user', content: question }],
          stream: true,
        },
        ownerId: ASK_OWNER,
        signal,
      });
    } catch (err) {
      throw new MidwayHttpError(
        `AI 网关暂不可用：${describeCallError(err)}`,
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    if (!res.ok) {
      throw new MidwayHttpError(
        `AI 网关暂不可用：${describeGatewayFailure(
          res.status,
          await readBody(res),
          res.headers.get('x-request-id')
        )}`,
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    // 2xx 却没有响应体（如反向代理返回的空 200）：同样是建立流失败
    if (!res.body) {
      throw new MidwayHttpError(
        'AI 网关暂不可用：响应没有事件流',
        HttpStatus.SERVICE_UNAVAILABLE
      );
    }
    // fetch 的响应体与 stream/web 的 ReadableStream 是两套类型声明，运行时是同一个对象
    return Readable.fromWeb(
      res.body as unknown as WebReadableStream<Uint8Array>
    );
  }
}
