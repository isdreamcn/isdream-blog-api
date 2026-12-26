import * as fs from 'fs';
import * as uuid from 'uuid';
import * as mime from 'mime';
import axios from 'axios';
import { Provide, Inject } from '@midwayjs/core';
import { MidwayHttpError } from '@midwayjs/core';
import type { UploadFileInfo } from '@midwayjs/busboy';
import { InjectEntityModel } from '@midwayjs/typeorm';
import type { ILogger } from '@midwayjs/core';
import { Repository } from 'typeorm';
import { File } from '../entity/file';
import { NotFountHttpError, ParameterError } from '../error/custom.error';
import { CommonFindListDTO } from '../dto/common';
import { MediaService } from './media.service';

@Provide()
export class FileService {
  @Inject()
  logger: ILogger;

  @Inject()
  mediaService: MediaService;

  @InjectEntityModel(File)
  fileModel: Repository<File>;

  // 转存远程文件到 media-api（友链图标、OAuth 头像；不写 File 表）
  async transferFile(url?: string, ownerId?: string | number) {
    if (!url || !/^https?:\/\//.test(url)) {
      return Promise.resolve({
        url,
      });
    }
    // media-api 自家的绝对 URL 内容哈希幂等，跳过转存少一次上传往返
    const mediaBase = process.env.MEDIA_API_BASE;
    if (mediaBase && url.startsWith(mediaBase.replace(/\/+$/, '') + '/')) {
      return Promise.resolve({ url });
    }
    const response = await axios.request({
      url,
      method: 'GET',
      responseType: 'arraybuffer',
      // URL 来自管理端输入（友链 icon）与 OAuth 头像，按 media-api 图片 25MB
      // 上限钳制下载体积并设超时，防止超大文件/挂起响应打爆内存或拖住请求
      maxContentLength: 25 * 1024 * 1024,
      maxBodyLength: 25 * 1024 * 1024,
      timeout: 30_000,
    });

    // 获取 MIME 类型
    const contentType =
      response.headers['content-type'] || 'application/octet-stream';

    // 解析 Content-Disposition 响应头中的文件名
    const contentDisposition = response.headers['content-disposition'];
    let filename = '';
    if (contentDisposition) {
      const match = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/.exec(
        contentDisposition
      );
      if (match && match[1]) {
        filename = match[1].replace(/['"]/g, '');
      }
    }

    // 如果无法从 Content-Disposition 中解析出文件名，则根据contentType生成filename
    if (!filename) {
      filename = `${uuid.v4()}.${mime.getExtension(contentType)}`;
    }

    let result;
    try {
      result = await this.mediaService.upload(
        Buffer.from(response.data),
        filename,
        contentType,
        ownerId
      );
    } catch (err) {
      // media 白名单外格式（415 BAD_MIME）：放弃转存，保留远程 URL 入库
      if (err instanceof MidwayHttpError && err.status === 415) {
        this.logger.warn(
          `transferFile 转存降级（media 白名单外格式），保留远程 URL：${url}`
        );
        return { url };
      }
      throw err;
    }

    return {
      url: result.url,
      filename,
      mimeType: result.mime,
    };
  }

  // 唯一上传统一入口：转存 media-api 并登记 File 表（url 存 media 绝对直链，
  // 本地不落盘；返回完整 File 行供封面/表情外键与文件列表复用）
  async createMediaFile(file?: UploadFileInfo, ownerId?: string | number) {
    if (!file) {
      throw new ParameterError('请选择要上传的文件');
    }

    const buffer = fs.readFileSync(file.data);
    const result = await this.mediaService.upload(
      buffer,
      file.filename,
      file.mimeType,
      ownerId
    );

    return await this.fileModel.save({
      filename: file.filename,
      mimeType: result.mime,
      url: result.url,
    });
  }

  async findFile(id: number) {
    const file = await this.fileModel.findOne({
      where: {
        id,
      },
    });

    if (!file) {
      throw new NotFountHttpError(`id为${id}的文件不存在`);
    }

    return file;
  }

  async deleteFile(id: number) {
    const file = await this.findFile(id);
    const res = await this.fileModel.remove(file);

    // url 末段即 media 文件 id：联动软删（直链 404，media 管理台可恢复）；
    // best-effort——media 侧失败仅告警，本地行已删，管理台可兜底
    const mediaId = file.url.substring(file.url.lastIndexOf('/') + 1);
    try {
      await this.mediaService.deleteFile(mediaId);
    } catch (err) {
      this.logger.warn(
        `media-api 联动软删失败（file id=${id}）：${err.message}`
      );
    }

    return res;
  }

  async findFileList({ page, pageSize, q }: CommonFindListDTO) {
    const queryBuilder = this.fileModel
      .createQueryBuilder('file')
      .where('file.url LIKE :q OR file.filename LIKE :q')
      .setParameters({
        q: `%${q}%`,
      });

    const data = await queryBuilder
      .orderBy('createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getMany();

    const count = await queryBuilder.getCount();

    return {
      data,
      count,
    };
  }
}
