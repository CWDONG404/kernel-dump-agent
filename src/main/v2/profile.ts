import { join } from 'node:path'

// 开发版本不迁移或回读已安装版本的案件、授权和模型设置。
// 显式测试目录由调用方继续执行本机路径和重解析点检查。
export function profileDirectory(installed: boolean, parent: string, override?: string) {
  return override || join(parent, installed ? 'KernelDumpAgentV2' : 'KernelDumpAgentV2-Dev')
}
