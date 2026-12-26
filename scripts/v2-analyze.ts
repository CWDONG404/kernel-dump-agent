import { resolve } from 'node:path'
import { EnginePool } from '../src/main/v2/bridge'
import { Journal, addSample, newCase } from '../src/main/v2/journal'
import { Collector } from '../src/main/v2/collector'
import { bindLocalProbe, inspect, localWorker } from '../src/main/v2/files'
import { current } from '../src/shared/v2/case'
import { createExercise } from '../src/main/v2/replay'

/** 离线脚本入口，避免 UI 启动开销。只读取明确提供的路径，结果含真实模块名和版本。 */
const paths=process.argv.slice(2)
const replay=paths.length===1&&paths[0]==='--demo'
if(!paths.length||paths.length>3) throw new Error('请显式提供一至三个 .dmp 文件，或仅用 --demo 读取合成回放')
const exe=resolve('resources/native/dump-engine.exe')
const guard=replay?undefined:localWorker(exe)
bindLocalProbe(guard?.check)
const pool=new EnginePool({exe})
const controller=new AbortController()
process.once('SIGINT',()=>controller.abort())
try {
  const file=replay?createExercise('counterexample'):newCase('命令行本地分析')
  if(!replay)for(const path of paths)addSample(file,await inspect(resolve(path)))
  const collector=new Collector(new Journal(file),{pool})
  await collector.initial(file.samples,controller.signal)
  console.log(JSON.stringify({source:replay?'合成练习':'本机 DbgEng',status:file.samples.map(s=>s.status),...current(file)},null,2))
  if(file.samples.some(s=>!s.open))process.exitCode=1
}finally{pool.close();guard?.close()}
