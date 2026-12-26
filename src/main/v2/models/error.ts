import type { ModelReceipt } from '../../../shared/v2/model'

const messages = {
  invalid_settings: '模型配置无效，请检查服务、基础地址、模型名、密钥选项和超时时间。',
  invalid_endpoint: '请填写服务基础地址，远程仅允许 HTTPS。本机仅允许明确的回环地址。请勿附带接口后缀、参数或凭据。',
  settings_unavailable: '无法读写模型配置。请检查本地配置文件及目录权限。',
  key_unavailable: '系统凭据保护不可用或密钥无法解密。请重新输入密钥或选择仅本次使用。',
  key_required: '请先为该服务配置密钥。',
  untested: '请先测试当前模型配置，再准备案件请求。',
  stale: '模型配置或预览已失效，请重新准备并核对。',
  invalid_request: '模型请求超出允许的字段、格式或大小范围。',
  unsupported: '当前服务未通过所需能力测试，请调整调查方式或重新测试。',
  cancelled: '模型请求已取消。',
  timeout: '模型请求已超时，请先核对发送记录。',
  redirect: '模型服务要求重定向，已阻止。请核对基础地址。',
  unauthorized: '模型服务拒绝认证或授权，请检查所选端点和密钥。',
  rate_limit: '模型服务限流或额度不足。',
  http: '模型服务返回错误状态，请核对地址、模型和协议。',
  network: '模型服务连接失败，请检查服务状态和网络。',
  invalid_response: '模型响应不符合协议或包含无法接受的内容。',
  too_large: '模型响应超出安全上限，已停止读取。',
  incomplete: '模型响应不完整或达到输出限制，已停止处理。',
  refused: '模型拒绝回答或内容被过滤。'
} as const

export type ModelErrorCode = keyof typeof messages

/** 不转发下游原始错误、异常原因或无约束的服务端文本。 */
export class ModelGatewayError extends Error {
  constructor(readonly code: ModelErrorCode, readonly receipt?: ModelReceipt) {
    super(messages[code])
    this.name = 'ModelGatewayError'
  }
}
