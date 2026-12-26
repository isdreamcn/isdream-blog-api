import { Controller, Get, Post, Inject, Body } from '@midwayjs/core';
import { Validate } from '@midwayjs/validation';
import type { Context } from '@midwayjs/koa';
import { InjectEntityModel } from '@midwayjs/typeorm';
import type { Repository } from 'typeorm';
import { Article } from '../entity/article';
import { Role } from '../decorator/role.decorator';
import { AskDTO } from '../dto/knowledge';
import { AiGatewayService } from '../service/ai-gateway.service';
import { KbSyncService } from '../service/kb-sync.service';
import { AskRateLimitMiddleware } from '../middleware/ask-rate-limit.middleware';

/** 示例问题取最近创建的几篇文章 */
const EXAMPLE_COUNT = 3;

@Controller('/knowledge')
export class KnowledgeController {
  @Inject()
  ctx: Context;

  @Inject()
  aiGatewayService: AiGatewayService;

  @Inject()
  kbSyncService: KbSyncService;

  @InjectEntityModel(Article)
  articleModel: Repository<Article>;

  /** 前台据此显示或隐藏问答入口，并取示例问题 */
  @Role(['pc'])
  @Get('/info')
  async info() {
    const enabled = this.aiGatewayService.enabled;
    if (!enabled) {
      return { data: { enabled, examples: [] } };
    }
    const articles = await this.articleModel.find({
      select: { id: true, title: true },
      order: { createdAt: 'DESC' },
      take: EXAMPLE_COUNT,
    });
    return {
      data: {
        enabled,
        examples: articles.map(article => `「${article.title}」讲了什么？`),
      },
    };
  }

  /**
   * 匿名问答：网关的事件流原样作响应体，不解析不重编码（因此不进 FormatMiddleware 的信封）。
   * text/event-stream 不在压缩范围内，逐块到达；另加的两个头应对反向代理的缓冲与改写
   */
  @Role(['pc'])
  @Post('/ask', { middleware: [AskRateLimitMiddleware] })
  @Validate()
  async ask(@Body() body: AskDTO) {
    const abort = new AbortController();
    // 客户端断开即中止发往网关的请求，免得继续生成没人看的回答
    this.ctx.req.on('close', () => abort.abort());
    this.ctx.body = await this.aiGatewayService.ask(
      body.question,
      abort.signal
    );
    this.ctx.type = 'text/event-stream; charset=utf-8';
    this.ctx.set('Cache-Control', 'no-cache, no-transform');
    this.ctx.set('X-Accel-Buffering', 'no');
  }

  @Get('/status')
  async status() {
    return { data: await this.kbSyncService.status() };
  }

  @Post('/rebuild')
  async rebuild() {
    return { data: { requeued: await this.kbSyncService.rebuild() } };
  }

  @Post('/retry-failures')
  async retryFailures() {
    return { data: { requeued: await this.kbSyncService.retryFailures() } };
  }
}
