import assert from 'node:assert/strict'
import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { experiment } from './v2-eval/experiment'
import { project } from './v2-eval/material'
import { blindReview } from './v2-eval/review'

const args = process.argv.slice(2)
async function save(name: string, value: unknown) {
  const output = join(project, '.tmp', name + '.json')
  const stat = await lstat(output).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  assert(!stat || (stat.isFile() && stat.nlink === 1), '结果文件必须是普通独立文件')
  await writeFile(output, JSON.stringify(value, null, 2) + '\n')
}
if (args.length === 1 && args[0] === '--help') {
  console.log('默认运行 H7 三组合成回放。--repeat 1..10 交错重复，--pin 指纹固定环境。')
  console.log('--native 增加 0x7E，--public-cache 再增加 0x9F/3 和 0x9F/4，仅使用项目中已核验的缓存。')
  console.log('--ollama-native 改用本机原生 /api/chat。仍需下列三个显式参数，地址只填 http://127.0.0.1:端口。')
  console.log('--blind-review 另存首轮结构复核卡。对照表只在主报告中，不导出模型文本。')
  console.log(
    '默认内存替身。使用本机服务需明确传入 --local-model http://127.0.0.1:端口/v1 --model 模型名 --allow-synthetic。'
  )
} else {
  const result = await experiment(args)
  const name = args.includes('--local-model') ? 'v2-evaluation-local' : 'v2-evaluation'
  const review = args.includes('--blind-review') ? blindReview(result.rows) : undefined
  await save(name, review ? { ...result, reviewKey: review.key } : result)
  if (review) {
    await save(name + '-blind', review.deck)
    console.log('结构复核卡 .tmp/' + name + '-blind.json。对照表在主报告中。')
  }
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
    '· 取证契约',
    result.passed + '/' + result.total,
    '· 同路径',
    result.samePaths + '/' + result.summary.samePath.total,
    '·',
    result.scope
  )
  console.log(
    '合成场景',
    result.summary.sampleSize.scenarios,
    '· 设计族',
    result.summary.sampleSize.designFamilies,
    '· 真实事故 0 · 模型意见未作语义评分'
  )
  console.log('实验指纹', result.pin)
  if (!result.ok) process.exitCode = 1
}
