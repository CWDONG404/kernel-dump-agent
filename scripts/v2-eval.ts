import assert from 'node:assert/strict'
import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { experiment } from './v2-eval/experiment'
import { project } from './v2-eval/material'

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log('默认运行 H7 三组合成回放。--repeat 1..10 交错重复，--pin 指纹固定环境。')
  console.log('--native 增加 0x7E，--public-cache 再增加 0x9F/3 和 0x9F/4，仅使用项目中已核验的缓存。')
  console.log(
    '默认内存替身。使用本机服务需明确传入 --local-model http://127.0.0.1:端口/v1 --model 模型名 --allow-synthetic。'
  )
} else {
  const result = await experiment(args)
  const output = join(
    project,
    '.tmp',
    args.includes('--local-model') ? 'v2-evaluation-local.json' : 'v2-evaluation.json'
  )
  const stat = await lstat(output).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  assert(!stat || (stat.isFile() && stat.nlink === 1), '结果文件必须是普通独立文件')
  await writeFile(output, JSON.stringify(result, null, 2) + '\n')
  console.table(
    result.rows.map(({ round, strategy, scenario, pass, actions, calls, ms, trace, stopKind }) => ({
      round,
      strategy,
      scenario,
      pass,
      actions,
      calls,
      ms,
      path: trace.join(' → '),
      stop: stopKind
    }))
  )
  console.log(
    result.mode,
    '·',
    result.passed + '/' + result.total,
    '· 同路径',
    result.samePaths + '/' + result.summary.samePath.total,
    '·',
    result.scope
  )
  console.log('实验指纹', result.pin)
  if (!result.ok) process.exitCode = 1
}
