import {
  Controller,
  Post,
  File,
  Get,
  Inject,
  Param,
  Del,
  Query,
} from '@midwayjs/core';
import { Validate } from '@midwayjs/validation';
import type { Context } from '@midwayjs/koa';
import { UploadMiddleware } from '@midwayjs/busboy';
import type { UploadFileInfo } from '@midwayjs/busboy';
import { FileService } from '../service/file.service';
import { CommonFindListDTO } from '../dto/common';

@Controller('/file')
export class FileController {
  @Inject()
  fileService: FileService;

  @Inject()
  ctx: Context;

  // 唯一上传入口：封面/表情/配图/附件统一转存 media-api 并登记 File 表
  // （响应完整 File 行：id 供封面/表情外键，url 为 media 绝对直链）
  // v4 busboy 不再全局解析,上传路由须显式挂 UploadMiddleware
  @Post('/upload', { middleware: [UploadMiddleware] })
  async uploadFile(@File() file: UploadFileInfo) {
    const ownerId = this.ctx.user?.id ?? this.ctx.user?.username;
    const data = await this.fileService.createMediaFile(file, ownerId);

    return {
      data: {
        ...data,
      },
    };
  }

  // media 记录（绝对 url）联动 media-api 软删，本地记录删行 + 清磁盘（见 fileService.deleteFile）
  @Del('/:id')
  async deleteFile(@Param('id') id: number) {
    await this.fileService.deleteFile(id);
  }

  @Get()
  @Validate()
  async findFileList(@Query() query: CommonFindListDTO) {
    return await this.fileService.findFileList(query);
  }
}
