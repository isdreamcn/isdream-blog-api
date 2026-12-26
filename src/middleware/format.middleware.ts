import { IMiddleware } from '@midwayjs/core';
import { Middleware } from '@midwayjs/core';
import { NextFunction, Context } from '@midwayjs/koa';
import { Stream } from 'node:stream';

@Middleware()
export class FormatMiddleware implements IMiddleware<Context, NextFunction> {
  public static getName(): string {
    return 'format';
  }

  resolve() {
    return async (ctx: Context, next: NextFunction) => {
      const result = await next();
      // 流式响应（如问答的 SSE）由控制器直接写 ctx.body，原样透传，不进信封
      if (ctx.body instanceof Stream) {
        return;
      }
      return {
        code: 200,
        message: 'OK',
        ...result,
      };
    };
  }

  match(ctx: Context) {
    return ctx.path.indexOf(process.env.KOA_GLOBAL_PREFIX) !== -1;
  }
}
