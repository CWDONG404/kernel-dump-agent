import { isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EnginePool } from '../src/main/v2/bridge'
import { Journal, addSample, newCase } from '../src/main/v2/journal'
import { Collector } from '../src/main/v2/collector'
import { bindLocalProbe, filePath, inspect, localTarget, localWorker } from '../src/main/v2/files'
import { locateEngine } from '../src/main/v2/enhancement'
import { project } from '../src/main/v2/reports/projection'
import { current } from '../src/shared/v2/case'
import { createExercise } from '../src/main/v2/replay'

const usage = '请提供一至三个获授权的本机 .dmp 文件，或单独指定 --demo 使用合成回放。' +
  '默认输出脱敏报告。加 --include-local-details 将输出可能敏感的本地原始判断。'

async function analyze(args: string[]) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const details = args.includes('--include-local-details')
  const paths = args.filter(value => value !== '--include-local-details')
  const replay = paths.length === 1 && paths[0] === '--demo'
  if (!paths.length || paths.length > 3 || args.length !== paths.length + Number(details)
    || (!replay && paths.some(value => value.startsWith('-') || !/\.dmp$/i.test(value)))) {
    console.error(usage)
    process.exitCode = 2
    return
  }
  console.error(details ? '原始判断可能含敏感的模块名、版本和地址。请勿直接转发或提交。'
    : '默认输出脱敏报告，仅含调查摘要和证据索引。分享前请复核。')
  if (!replay) console.error('仅在本机离线读取文件。文件路径可能留在终端和命令行历史中。')
  let guard: ReturnType<typeof localWorker> | undefined
  let pool: EnginePool | undefined
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.once('SIGINT', cancel)
  let failure = '无法完成合成回放。'
  try {
    const file = replay ? createExercise('counterexample') : newCase('命令行本地分析')
    if (!replay) {
      failure = '请使用本机常规文件路径，不支持父目录段、设备路径或网络共享。'
      // 在消除路径段之前检查，避免将不允许的路径默默替换为另一份样本。
      const selected = paths.map(path => filePath(isAbsolute(path) ? path : process.cwd() + sep + path.replace(/^\.[\\/]/, '')))
      failure = '无法核验调试器或本机固定磁盘。请检查原生构建、清单和运行目录。'
      const base = fileURLToPath(new URL('../resources/native', import.meta.url))
      const scratch = fileURLToPath(new URL('../.tmp/v2-analyze', import.meta.url))
      const exe = join(base, 'dump-engine.exe')
      // 只信任当前项目经清单核验的原生构建，绝不从调用方 CWD 或桌面用户目录查找替代引擎。
      async function validate() {
        const runtime = await locateEngine(base, scratch)
        if (runtime.exe !== exe) throw Error()
        if (guard) await localTarget(scratch, 'directory-or-new')
      }
      await validate()
      guard = localWorker(exe)
      if (!await guard.check(base, 'directory')) throw Error()
      bindLocalProbe(guard.check)
      pool = new EnginePool({ exe, scratch, validate })
      failure = '未能读取输入。请核对本机固定盘、文件权限和 x64 PAGEDU64 转储格式。'
      for (const path of selected) addSample(file, await inspect(path))
    }
    failure = '本机离线调查未完成，请检查调试器和输入文件。'
    const collector = new Collector(new Journal(file), { pool })
    await collector.initial(file.samples, controller.signal)
    controller.signal.throwIfAborted()
    // 临时 CLI 案件不入库，没有可返回历史查找的交接编号。
    const { handoffId: _id, ...redacted } = project(file)
    console.log(JSON.stringify({
      source: replay ? '合成回放' : '本机 DbgEng', status: file.samples.map(s => s.status),
      ...(details ? current(file) : redacted)
    }, null, 2))
    if (file.samples.some(s => !s.open)) {
      console.error('未能打开全部样本。请核对运行文件完整性及转储支持范围。')
      process.exitCode = 1
    }
  } catch {
    console.error(controller.signal.aborted ? '已取消。' : failure)
    process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', cancel)
    pool?.close()
    guard?.close()
  }
}

await analyze(process.argv.slice(2))
