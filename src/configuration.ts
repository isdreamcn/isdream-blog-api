import { Configuration, App, CommonJSFileDetector } from '@midwayjs/core';
import * as koa from '@midwayjs/koa';
import * as orm from '@midwayjs/typeorm';
import * as jwt from '@midwayjs/jwt';
import * as dotenv from 'dotenv';
import * as validation from '@midwayjs/validation';
import * as info from '@midwayjs/info';
import * as busboy from '@midwayjs/busboy';
import * as crossDomain from '@midwayjs/cross-domain';
import { join } from 'path';
import { readFileSync, existsSync } from 'fs';
import { DefaultErrorFilter } from './filter/default.filter';
import { NotFoundFilter } from './filter/notfound.filter';
import { ReportMiddleware } from './middleware/report.middleware';
import { FormatMiddleware } from './middleware/format.middleware';
import { JwtMiddleware } from './middleware/jwt.middleware';
import { AuthGuard } from './guard/auth.guard';
import { KbSyncService } from './service/kb-sync.service';

// 不限制监听数量
require('events').EventEmitter.defaultMaxListeners = 0;

// load .env file
dotenv.config();
const envPath = join(__dirname, `../.env.${process.env.CURRENT_ENV}`);
if (existsSync(envPath)) {
  const config = dotenv.parse(readFileSync(envPath));
  for (const k in config) {
    process.env[k] = config[k];
  }
}

@Configuration({
  detector: new CommonJSFileDetector(),
  imports: [
    koa,
    orm,
    jwt,
    validation,
    busboy,
    crossDomain,
    {
      component: info,
      enabledEnvironment: ['local'],
    },
  ],
  importConfigs: [join(__dirname, './config')],
})
export class ContainerLifeCycle {
  @App('koa')
  app: koa.Application;

  async onReady() {
    // media 转存链路（头像/友链图标/编辑器配图）的必备配置缺失时启动期失败，
    // 不留「首个上传请求才报错」的隐雷；缺失键名一并列出便于排障
    const mediaRequiredKeys = [
      'MEDIA_TOKEN_URL',
      'MEDIA_API_BASE',
      'MEDIA_CLIENT_ID',
      'MEDIA_CLIENT_SECRET',
    ];
    const missing = mediaRequiredKeys.filter(k => !process.env[k]);
    if (missing.length > 0) {
      throw new Error(
        `media-api 转存配置缺失: ${missing.join(
          ', '
        )}，请参照 .env.example 补齐`
      );
    }

    // add middleware
    this.app.useMiddleware([ReportMiddleware, JwtMiddleware, FormatMiddleware]);
    // add filter
    this.app.useFilter([NotFoundFilter, DefaultErrorFilter]);
    // add guard
    this.app.useGuard([AuthGuard]);

    // 知识库同步循环（未启用时 start 内部直接返回）。jest 下不启动：测试连的是本地
    // MySQL，本机若配了 AI 键，用例会真的开始向网关入库。按 jest 注入的进程标识判断
    // 而不看 app.getEnv()：IDE 或直接运行 jest 不经 test 脚本，MIDWAY_SERVER_ENV 未必
    // 设得上，环境名会回退成 env 文件里的 NODE_ENV
    if (process.env.JEST_WORKER_ID === undefined) {
      const kbSyncService = await this.app
        .getApplicationContext()
        .getAsync(KbSyncService);
      kbSyncService.start();
    }
  }
}
