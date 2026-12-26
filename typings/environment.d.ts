export {};

declare global {
  namespace NodeJS {
    interface ProcessEnv {
      NODE_ENV: 'development' | 'production';
      KOA_PORT: string;
      KOA_GLOBAL_PREFIX: string;
      MYSQL_HOST: string;
      MYSQL_PORT: string;
      MYSQL_USERNAME: string;
      MYSQL_PASSWORD: string;
      MYSQL_DATABASE: string;
      MYSQL_SYNC: string;
      ADMIN: string;
      ADMIN_PASSWORD: string;

      // SEO 资源收录
      // bing
      SEO_BING_HOST?: string;
      SEO_BING_KEY?: string;
      SEO_BING_KEY_LOCATION?: string;

      // baidu
      SEO_BAIDU_SITE?: string;
      SEO_BAIDU_TOKEN?: string;

      // 知识库（前台问答 + 文章同步，经 ai-api 网关）
      // 三键齐备才启用；AI_API_TOKEN_URL 缺省复用 MEDIA_TOKEN_URL
      AI_API_BASE_URL?: string;
      AI_API_CLIENT_ID?: string;
      AI_API_CLIENT_SECRET?: string;
      AI_API_TOKEN_URL?: string;
      // 文章地址前缀，入库时随文档交给网关；不配置则入库文档不带地址
      BLOG_BASE_URL?: string;
    }
  }
}
