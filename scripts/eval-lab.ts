import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evaluate } from './eval-lab/run'
import { LabError } from './eval-lab/schema'

/** stdout 只输出可保存的结果。绝不回显运行错误中的路径、调试内容或模型响应。 */
export async function main(args:string[]) {
  if (args.length === 1 && args[0] === '--help') {
    console.log([
      'node --import tsx scripts/eval-lab.ts [--repeat 1..10] [--pin 64位实验指纹]',
      '默认生成六份转储，离线运行两次。未配符号时 C005 无法确认线程对象，该项预期失败并返回 1。',
      '--public-cache 仅为生成的 C005 和 C006 使用固定的 22621.382 本机公开缓存，不下载。',
      '--manifest 本机清单绝对路径.json    只读授权样本，禁止模型',
      '--local-model http://127.0.0.1:端口/v1 --model 本机模型名 --allow-synthetic    仅合成样本',
      '清单与计分说明见 docs/v2/eval-lab.md。'
    ].join('\n'))
    return 0
  }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT',cancel)
  try {
    const report = await evaluate(args,controller.signal)
    console.log(JSON.stringify(report,null,2))
    return report.rows.every(r => r.result.contract && r.budget) ? 0 : 1
  } catch (error) {
    console.error(controller.signal.aborted ? '实验已取消。' : error instanceof LabError ? error.message :
      '实验未能完成。请检查本机引擎、运行时、样本身份及已授权的本机服务。')
    return controller.signal.aborted ? 130 : 2
  } finally { process.removeListener('SIGINT',cancel) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2))
}
