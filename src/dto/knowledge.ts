import { Rule } from '@midwayjs/validation';
import * as RuleType from 'joi';

/** 问题长度上限（字符），与 wiki 匿名问答接口一致 */
export const ASK_QUESTION_MAX_CHARS = 500;

export class AskDTO {
  @Rule(
    RuleType.string()
      .trim()
      .min(1)
      .max(ASK_QUESTION_MAX_CHARS)
      .required()
      .messages({
        'string.base': '问题不能为空',
        'string.empty': '问题不能为空',
        'any.required': '问题不能为空',
        'string.max': `问题至多 ${ASK_QUESTION_MAX_CHARS} 字符`,
      })
  )
  question: string;
}
