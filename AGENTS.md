# isdream-blog-api

isdream.cn 博客后端:Midway 4(Node ≥20,TS 5)+ Koa + TypeORM(MySQL)。含 OAuth 登录(isdream-oauth 对接 account-api)、文件上传转存 media-api(sharp 压缩为 w100/w750/w2560.webp 三档)、SEO 推送(bing/baidu)。包管理器 pnpm(10.x),勿用 npm/yarn。

## 常用命令

```bash
pnpm dev        # 本地开发,CURRENT_ENV=local,端口取 .env KOA_PORT(默认 7001)
pnpm build      # mwtsc 构建,产物 dist/
pnpm start      # build 后 node bootstrap.js 宿主进程启动
pnpm test       # jest 单测直跑(CURRENT_ENV=local,MIDWAY_SERVER_ENV=unittest,不监听端口)
pnpm cov        # 覆盖率
pnpm lint       # mwts 检查;lint:fix 自动修复
```

Docker 双模式部署详见 README.md §3,要点:统一走 `pnpm docker:*` 脚本(镜像 tag 取 package.json 版本,直接 `docker compose` 调用会回退 latest 造成双 tag 漂移);改源码后需先 `docker:build`;跨 shared/bundled 模式切换必须先 down。

## 目录与分层

- `src/controller` → `src/service` → `src/entity`(TypeORM);`src/dto` 为入参校验 DTO(@midwayjs/validation,`RuleType` 取自 joi,路由上配 `@Validate()`)
- `src/config` — Midway 配置;环境变量全部经 `src/configuration.ts` 顶部 dotenv 加载(`.env` 先载,`.env.{CURRENT_ENV}` 后载覆盖)
- `src/guard/auth.guard.ts` + `src/decorator/role.decorator.ts` — 全局鉴权
- `src/middleware` — report / jwt / format 三件套;`src/filter` — 全局错误过滤器
- `src/service/media.service.ts` — media-api 转存链路;`src/service/seo.service.ts` — 收录推送
- `src/service/ai-gateway.service.ts` — ai-api 网关客户端(领牌、问答流、入库/移除);`src/service/kb-sync.service.ts` — 知识库同步 worker(进程内单例,随 onReady 启动)
- `test/controller` — jest 集成测试;`typings/environment.d.ts` — 环境变量类型

## 关键约定与坑

- **鉴权默认收紧**:未标 `@Role()` 的路由在 AuthGuard 中默认按 `['admin']` 处理(需管理员 JWT)。角色语义:`'pc'` = 公开(不校验)、`'login'` = 登录用户、`'admin'` = 管理员。新增公开接口必须显式标 `@Role(['pc'])`。
- **响应格式**:全局 `FormatMiddleware` 统一包裹 `{code: 200, message: 'OK', ...result}`,controller 直接返回业务对象即可,不要手动包 code/message。例外:GET `/file/` 路径与不带 `KOA_GLOBAL_PREFIX` 前缀的路径不包裹;controller 把流(如问答的 SSE)直接赋给 `ctx.body` 时同样不包裹。
- **环境变量**:模板见 `.env.example`,真实 `.env*` 不入库。`MEDIA_TOKEN_URL / MEDIA_API_BASE / MEDIA_CLIENT_ID / MEDIA_CLIENT_SECRET` 四键必填,缺失时 onReady 启动期直接抛错(故意设计,勿改为懒校验)。知识库的 `AI_API_BASE_URL / AI_API_CLIENT_ID / AI_API_CLIENT_SECRET` 三键则**可选**:齐备才启用问答与同步,缺省整体停用(勿改成启动期必填)。
- **文章 `updatedAt` 由 MySQL 推进**:它是 `update: false` 的普通列,靠 `ON UPDATE CURRENT_TIMESTAMP(6)` 更新(不用 `@UpdateDateColumn`:TypeORM 给它追加的 `CURRENT_TIMESTAMP` 不带精度,时间被截到整秒、再次保存还会回退),知识库同步靠它发现文章变化。原生 SQL 写 article 且不希望触发重新入库时须显式 `updatedAt = updatedAt` 钉住;QueryBuilder 的 `set()` 会因 `update: false` 滤掉这一列,钉不住。
- **Docker env 合并**:compose 的 `env_file`(.env → .env.prod)同名键即使留空也会覆盖前层非空值,不打算覆盖的键须整行删除。
- **双视角地址**:同机服务在容器内用 `host.docker.internal`,`.env` 写本地直觉形态(`localhost`),差异由 compose `environment` 或 `.env.prod` 覆盖;远程端点与 iss 校验类配置两视角同值,不参与覆盖。
- 装饰器与类型统一从 `@midwayjs/core` 导入(v4 已合并 `@midwayjs/decorator`);装饰签名引用的纯类型(Context/ILogger/UploadFileInfo 等)用 `import type`,isolatedModules 下混用会编译报错。
- 上传组件为 `@midwayjs/busboy`(v4 起 upload 更名),配置键 `busboy`,`fileSize` 为 `limits.fileSize` 数字字节;**不再全局解析**,上传路由须显式挂 `UploadMiddleware`(见 file.controller)。
- 注释与文档统一中文;lint 用 mwts(Google 风格),`endOfLine: auto`。

## 提交规范

commitlint + husky 强制 conventional commits,交互式提交用 `pnpm commit`(commitizen)。本次任务的改动通过验证后可自行本地 commit:只暂存本次任务的文件,描述用 conventional commits + 中文;push、回滚、变基等其余 git 写操作须用户确认。

## 变更敏感区前先读

- 改部署/compose/Dockerfile:先读 `README.md` §3
- 改 OAuth/登录:先读 `.env.example` 中 OAUTH_* 注释与 `src/service/user.service.ts`
- 改上传链路:先读 `src/service/file.service.ts` 与 `src/service/media.service.ts`
- 改知识库同步/问答:先读 `src/service/kb-sync.service.ts` 顶部注释、`src/service/ai-gateway.service.ts` 与 `README.md` §4
