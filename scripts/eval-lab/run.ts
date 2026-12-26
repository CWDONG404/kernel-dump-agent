import { readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { release, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EnginePool } from '../../src/main/v2/bridge'
import { Collector } from '../../src/main/v2/collector'
import { Investigator, limits } from '../../src/main/v2/agent'
import { Journal, addSample, newCase } from '../../src/main/v2/journal'
import { ModelGateway } from '../../src/main/v2/models'
import { verifyStamp } from '../../src/main/v2/files'
import type { FileInfo, Turn } from '../../src/shared/v2/case'
import { dataset, scratchDirectory } from './dataset'
import { tokenAudit } from './budget'
import { assets, copyCache } from '../v2-eval/material'
import { measure } from '../v2-eval/service'
import { observe } from './evidence'
import { score, summarize, type Run, type Stop } from './score'
import { LabError, parseArgs, sha, type Loopback, type Strategy } from './schema'

const repo = fileURLToPath(new URL('../../',import.meta.url))
const exe = join(repo,'resources/native/dump-engine.exe')
const task = '补查现场和缺失的证据，检查可能推翻当前判断的材料。证据不足时停查。'
const sources = [
  'package-lock.json','scripts/fixture-dump.mjs','scripts/v2-native-fixture.mjs','scripts/eval-lab.ts',
  'scripts/v2-eval/material.ts','scripts/v2-eval/service.ts','scripts/v2-harness.ts',
  ...['schema','dataset','evidence','score','run','budget'].map(n => 'scripts/eval-lab/'+n+'.ts'),
  ...['agent','collector','bridge','files','judgment','journal','planning','reasoning','named','vault','symbol-source/identity',
    'models/index','models/probes','models/protocol','models/settings','models/transport','models/error'].map(n => 'src/main/v2/'+n+'.ts'),
  'src/shared/bugcheck.ts','src/shared/v2/native.ts','src/shared/v2/case.ts','src/shared/v2/model.ts',
  'src/shared/v2/operation.ts','src/shared/v2/scene.ts','src/shared/v2/handoff.ts','src/main/v2/lab-fixture.mjs'
]

async function versions() {
  const hash = async (path:string) => sha(await readFile(join(repo,path)))
  const native:Record<string,string> = {}
  for (const name of ['dump-engine.exe','dbgcore.dll','dbgeng.dll','dbghelp.dll','dbgmodel.dll','msdia140.dll']) {
    native[name] = await hash('resources/native/'+name)
  }
  const runtime = JSON.parse(await readFile(join(repo,'resources/native/dbgeng-runtime.json'),'utf8'))
  if (native['dump-engine.exe'] !== runtime.workerSha256?.toLowerCase() || !/^[0-9.]+$/.test(runtime.version))
    throw new LabError('引擎与构建记录不匹配，请重新构建本机调试引擎。')
  const source = sha(JSON.stringify(await Promise.all(sources.map(hash))))
  return {node:process.version, platform:process.platform, os:release(), runtime:runtime.version as string, source, native}
}

// 限定使用显式 IPv4 回环和唯一资源。禁用代理、重定向和连接复用，完全绕开环境代理设置。
function direct(local:Loopback):typeof fetch {
  const port = Number(new URL(local.endpoint).port)
  return async (url,init) => {
    if (url !== local.endpoint+'/chat/completions' || init?.method !== 'POST' || typeof init.body !== 'string' ||
        new Headers(init.headers).has('authorization')) throw new Error('回环请求越界')
    const body = init.body
    return new Promise<Response>((done,fail) => {
      const req = request({hostname:'127.0.0.1', port, path:'/v1/chat/completions', method:'POST',
        headers:{'Content-Type':'application/json', Accept:'application/json'}, agent:false, signal:init.signal ?? undefined}, res => {
        const parts:Buffer[] = []
        let bytes = 0
        res.on('error',fail)
        res.on('data',(part:Buffer) => {
          bytes += part.length
          if (bytes > 1024*1024) return res.destroy(new Error('响应超出限制'))
          parts.push(part)
        })
        res.on('end',() => {
          try {
            const status = res.statusCode ?? 502
            done(new Response([204,205,304].includes(status) ? null : Buffer.concat(parts),{status}))
          } catch (error) { fail(error) }
        })
      })
      req.on('error',fail)
      req.end(body)
    })
  }
}

function reason(turn?:Turn):Stop {
  if (!turn) return 'initial'
  if (turn.steps.some(st => st.source === 'denied')) return 'failed'
  if (/^连续/.test(turn.stop)) return 'no-gain'
  if (/预算|用完|额度|上限/.test(turn.stop)) return 'limit'
  if (/^(当前问题|没有需要|模型停止补查)/.test(turn.stop)) return 'normal'
  return 'failed'
}

// 严格隔离试次。除经核验的文件身份外，此函数看不到预期结果、标签、评分规则或前一轮案件。
async function analyze(identity:FileInfo,strategy:Strategy,scratch:string,signal:AbortSignal,model?:ModelGateway,cache?:string) {
  const file = newCase('独立盲测')
  const sample = addSample(file,{...identity})
  if(cache)sample.roots=[cache]
  const pool = new EnginePool({exe,scratch})
  const journal = new Journal(file)
  const collector = new Collector(journal,{pool})
  const start = Date.now()
  try {
    await collector.initial([sample],signal)
    if(cache){
      if(!sample.open || sample.open.value.code!==0x9f || Number(sample.open.value.args[0])!==4)
        throw new LabError('合成 PnP 对照初查失败。')
      await collector.resymbol(sample,['m0'],signal,'核实合成 PnP 对照的内核类型')
      if(sample.modules[0]?.symbolState!=='matched')throw new LabError('合成 PnP 对照的固定内核 PDB 未能匹配。')
    }
    const initialMs = Date.now() - start
    const before = observe(journal)
    let turn:Turn|undefined
    if (sample.open && sample.status !== 'failed' && strategy !== 'initial') {
      if (strategy === 'local') {
        turn = await new Investigator(collector).ask({scope:'A',goal:task,method:'local',strategy:'D3'},signal)
      } else {
        if (!model) throw new LabError('模型未授权。')
        const agent = new Investigator(collector,{model,consent:async p => {
          if(p.kind!=='model')return false
          measure(p.payload,false)
          return true
        }})
        turn = await agent.ask({scope:'A',goal:task,method:'model',strategy,grant:{
          requests:limits.calls,bytes:limits.bytes,pause:true,fields:{question:false,names:false,versions:false}
        }},signal)
      }
    }
    signal.throwIfAborted()
    const elapsedMs = Date.now()-start
    await verifyStamp(sample.file)
    const after = turn ? observe(journal,turn) : before
    const {inputTokens,outputTokens,tokenBudget,overrun} = tokenAudit(file.sends.map(e=>e.receipt?.usage),limits)
    const calls = turn?.calls ?? 0, requestBytes = turn?.bytes ?? 0
    const budget = calls <= limits.calls && (turn?.actions ?? 0) <= limits.actions &&
      (turn?.elapsedMs ?? 0) <= limits.elapsedMs && requestBytes <= limits.bytes &&
      calls === file.sends.length && !overrun
    const stop:Stop = sample.open && !sample.error ? reason(turn) : 'failed'
    const checks = turn?.steps.flatMap(st => st.action ? [st.action] : []) ?? []
    return {
      before, after, measuredHash:sample.file.sha256,
      data:{strategy,stop,initialMs,elapsedMs,calls,requestBytes,inputTokens,outputTokens,tokenBudget,budget,
        verifiedControlSymbols:!!cache,
        actions:checks.map(a => a.op),candidateCount:after.ranked.length,status:sample.status,
        unsuccessfulChecks:file.evidence.filter(e => e.source==='dbgeng' && e.coverage==='failed').length,
        decision:JSON.stringify([stop,after.code,after.subtype,after.site,after.conflict,after.ranked,after.strong,after.gaps]),
        path:JSON.stringify(checks)}
    }
  } finally { pool.close() }
}

export async function evaluate(args:string[],signal:AbortSignal) {
  const options = parseArgs(args)
  const local = options.mode === 'generated' ? options.local : undefined
  const temp = await scratchDirectory()
  try {
    const data = await dataset(options,temp,signal)
    const build = await versions()
    const publicCache = options.mode==='generated'&&options.publicCache
    const pin = sha(JSON.stringify([build,data.fingerprint,options.mode,local ?? null,limits,task,publicCache?assets:null]))
    if (options.pin && options.pin !== pin) throw new LabError('实验指纹不符。未启动引擎或进行模型探测。')
    const cache=publicCache?await copyCache(temp).catch(()=>{
      throw new LabError('合成对照所需的固定 PE/PDB 缓存缺失或不匹配。未联网或探测服务。')
    }):undefined
    let model:ModelGateway|undefined
    let probe
    if (local) {
      model = new ModelGateway({directory:join(temp,'model'),fetch:direct(local)})
      await model.saveSettings({baseUrl:local.endpoint,model:local.model,protocol:'chat',provider:'ollama',timeoutMs:30_000})
      const settings = await model.testConnection(signal)
      const cap = settings.capabilities!
      probe = {model:local.model,protocol:cap.protocol,tools:cap.tools,structured:cap.structured,json:cap.jsonMode,requests:cap.probes}
    }
    const rows:Run[] = []
    for (let round=1; round<=options.repeat; round++) {
      for (const [i,{label,identity}] of data.records.entries()) {
        const plans:Strategy[] = ['initial','local']
        if (model) plans.push('B+','D3')
        if ((round+i)%2===0) plans.reverse()
        for (const strategy of plans) {
          signal.throwIfAborted()
          const control=options.mode==='generated'&&['C005','C006'].includes(label.id)
          const trial = await analyze(identity,strategy,join(temp,'scratch-'+rows.length),signal,model,control?cache:undefined)
          if (trial.measuredHash && trial.measuredHash !== label.sha256)
            throw new LabError(label.id+' 内容身份发生变化，结果已丢弃。')
          rows.push({id:label.id,round,...trial.data,
            result:score(label,trial.before,trial.after,trial.data.stop,strategy === 'initial',trial.data.budget)})
        }
      }
    }
    if (JSON.stringify(await versions()) !== JSON.stringify(build)) throw new LabError('运行期间实验代码或引擎发生变更，结果已丢弃。')
    const confirmed = data.records.flatMap(({label})=>label.root.kind==='driver'?[label.root.recordSha256]:[])
    return {
      schema:1,mode:options.mode,pin,build,limits,probe,
      dataset:{fingerprint:data.fingerprint,revision:data.revision,samples:data.records.length,
        confirmedDrivers:confirmed.length,distinctDriverRecords:new Set(confirmed).size,
        independentIncidents:options.mode==='generated'?0:null,
        controlCache:cache?'pinned-22621.382':'none'},
      repeat:options.repeat,summary:summarize(rows),
      rows:rows.map(({decision,path,...safe}) => safe),
      scope:'首轮按独立样本计分。排名统计候选检索，现场不证明根因。引用核验只检查可追溯性。null 表示无适用分母或服务未提供用量。'
    }
  } finally {
    if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('kda-lab-'))
      await rm(temp,{recursive:true,force:true,maxRetries:8})
  }
}
