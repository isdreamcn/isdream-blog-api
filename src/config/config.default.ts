import { MidwayConfig } from '@midwayjs/core';
import { uploadWhiteList } from '@midwayjs/busboy';
import joi from '@midwayjs/validation-joi';
import { toBoolean } from '../utils';
import { logsPath, uploadTmpdir } from './config.custom';

process.env.MIDWAY_LOGGER_WRITEABLE_DIR = logsPath;

export default {
  // use for cookie sign key, should change to your own and keep security
  keys: '1670827585510_1877',
  koa: {
    port: Number(process.env.KOA_PORT),
    globalPrefix: process.env.KOA_GLOBAL_PREFIX,
    proxy: true,
  },
  cors: {
    origin: '*',
  },
  // v4 校验组件为抽象层,须注册具体实现并设为默认
  validation: {
    validators: {
      joi,
    },
    defaultValidator: 'joi',
  },
  jwt: {
    secret: process.env.HS256_SECRET,
    expiresIn: '30d', // https://github.com/vercel/ms
    algorithm: 'HS256',
  },
  midwayLogger: {
    default: {
      dir: logsPath,
      // 写入文本的日志等级
      level: 'warn',
      // 控制台输出的日志等级
      consoleLevel: 'warn',
    },
  },
  typeorm: {
    dataSource: {
      default: {
        /**
         * 单数据库实例
         */
        type: 'mysql',
        host: process.env.MYSQL_HOST,
        port: Number(process.env.MYSQL_PORT),
        username: process.env.MYSQL_USERNAME,
        password: process.env.MYSQL_PASSWORD,
        database: process.env.MYSQL_DATABASE,
        // 如果第一次使用，不存在表，有同步的需求可以写 true，注意会丢数据
        synchronize: toBoolean(process.env.MYSQL_SYNC),
        logging: false,
        // 会话时区口径：须与服务器会话时区一起切到 UTC（订正窗口原子切换）。
        // 缺省 local（容器 CST）时 Date 序列化为 CST 串、CST 会话解释后 instant 正确；
        // 全局翻转为 UTC 会话后 local 序列化会把 instant 写偏 +8h，故须显式对齐
        timezone: '+00:00',

        // 配置实体模型
        entities: [
          'entity', // 特定目录
        ],
      },
    },
  },
  busboy: {
    // mode: UploadMode, 默认为file，即上传到服务器临时目录，可以配置为 stream
    mode: 'file',
    limits: {
      // fileSize: number, 最大上传文件大小（字节），25MB
      fileSize: 25 * 1024 * 1024,
    },
    // whitelist: string[]，文件扩展名白名单
    whitelist: uploadWhiteList,
    // tmpdir: string，上传的文件临时存储路径
    tmpdir: uploadTmpdir,
    // cleanTimeout: number，上传的文件在临时目录中多久之后自动删除，默认为 5 分钟
    cleanTimeout: 5 * 60 * 1000,
    // base64: boolean，设置原始body是否是base64格式，默认为false，一般用于腾讯云的兼容
    base64: false,
  },
} as MidwayConfig;
