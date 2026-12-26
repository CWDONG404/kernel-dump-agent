import type { CaseFile, ModelCheck, Target, Turn } from '../../shared/v2/case'
import { askTargets } from '../../shared/v2/case'
import { handoff, activeSite } from '../../shared/v2/handoff'
import { observationView, uniqueEvidence } from '../../shared/v2/module-record'
import { canFaultDetails, targetLabel } from '../../shared/v2/operation'

// 非自由文本的权威字段只取本轮确实展示过的样本、动作和记录。意见里的自然语言
// 只用于标出可能的矛盾，不作为现场事实，不产生操作，更不能据此给模型打“语义正确”分。
interface Fact {
  sample: Target
  topic: 'queue' | 'operation' | 'address' | 'power'
  observation: string
  code: string
  ref: string
}
const clauses = (text: string) =>
  text
    .normalize('NFKC')
    .split(/(?<=[。!?\n])/u)
    .filter((sentence) => !sentence.includes('?') && !/假如|如果|假设|若是|是否|能否/.test(sentence))
    .flatMap((sentence) => sentence.split(/[，,；;]/u))
const conditional =
  /尚未|不(?:是|能|在|排|属|代表|确定|清楚)|并非|未(?:见|能|向|在|经|转|交|排|确认|必)|没(?:有)?|无法|有待|待查|仍需|疑似|可能|假[设如]|如果|若|是否|需要|需核|不能|证据不足|可能性|推测|也许|\b(?:if|not|no|might|may|could|whether|unclear|possibly|unconfirmed)\b/i
function readsAsOpposite(text: string, f: Fact) {
  // 仅识别明确单个主体的直接陈述。问句、否定、假设和多个样本混排一律交给使用者判断。
  return clauses(text).some((part) => {
    if (conditional.test(part)) return false
    const subjects = [...part.matchAll(/(?<![a-z0-9_.])([ABC])(?![a-z0-9_.])/gi)]
    const first = subjects[0]
    if (!first || subjects.length !== 1 || first[1]!.toUpperCase() !== f.sample) return false
    const phrase = part
      .slice(first.index + 1)
      .trim()
      .slice(0, 48)
    if (f.topic === 'queue') {
      const queued =
        /(?:仍|还|正在|处于|停在|留在|在|位于)(?:停留)?(?:在|处于)?(?:发送前(?:的)?(?:等待)?)?(?:队列|排队)|\bqueued\b/i.test(
          phrase
        )
      const forwarded =
        /(?:已|已经|已被|完成)(?:向下|往下|向下层|下发|被)?(?:转交|传递|转发|交给|交至|下发)|\bforwarded\b/i.test(
          phrase
        )
      if (queued !== forwarded) return f.code === (queued ? 'forwarded' : 'queued')
    }
    if (f.topic === 'power') {
      const target = /(?:目标(?:状态)?|请求(?:状态)?|target)\s*(?:为|是|=|:|is)?\s*([SD]\d)\b/i.exec(phrase)?.[1]
      return !!target && target.toUpperCase() !== f.code
    }
    if (f.topic === 'operation') {
      const op = /(?:访问类型|访问操作|异常类型|正在)\s*(?:是|为|=|:)?\s*(读|写|执行)/.exec(phrase)?.[1]
      return !!op && op !== f.code
    }
    if (f.topic === 'address') {
      const zero = /(?:访问|写入|读[取]?|执行|访问目标[是为])了?(?:零地址|0x0+\b)/i.test(phrase)
      return zero && f.code !== 'zero'
    }
    return false
  })
}

function facts(file: CaseFile, turn: Turn, visible: Set<string>) {
  const values: Fact[] = []
  const scope = askTargets(turn.scope)
  const evidence = uniqueEvidence(file)
  for (const original of file.samples) {
    const id = original.id
    if (!scope.includes(id) || original.symbolSnapshot) continue
    const sample = observationView(file, original)
    function add(ref: string, topic: Fact['topic'], code: string, observation: string, ops: string[]) {
      const e = evidence.get(ref)
      if (
        !visible.has(ref) ||
        !e ||
        e.target !== id ||
        !ops.includes(e.op) ||
        !['complete', 'partial'].includes(e.coverage)
      )
        return
      if (e.source !== 'manual' && e.epoch !== sample.epoch) return
      if (e.source === 'manual' ? topic !== 'queue' : e.source !== (file.replay ? 'replay' : 'dbgeng')) return
      values.push({ sample: id, topic, code, observation, ref })
    }
    const record = handoff(sample)
    const wait = record.wait
    if (record.status === 'linked' && wait && sample.waits && wait.state !== 'unknown') {
      const state = wait.state === 'queued' ? '在发送前排队' : '已交给下层'
      add(
        sample.waits.ref,
        'queue',
        wait.state,
        (wait.origin === 'manual' ? '人工标注 · ' : '合成回放 · ') + state,
        ['manual', 'wait']
      )
    }
    const active = activeSite(sample)
    const power =
      sample.power?.value.detailed &&
      active &&
      sample.power.value.layers.slice(0, 10).includes(active.layer) &&
      targetLabel(active.layer)
    if (power && sample.power) add(sample.power.ref, 'power', power, '请求目标 ' + power, ['power', 'powerDetails'])
    const f = sample.fault?.value
    if (f && sample.fault && f.access && canFaultDetails(sample)) {
      const action = { read: '读', write: '写', execute: '执行' }[f.access]
      add(sample.fault.ref, 'operation', action, '访问操作 · ' + action, ['fault', 'faultDetails'])
      if (f.detailed && f.targetClass) {
        const location = { zero: '零地址', low: '低地址', kernel: '内核地址', other: '其他地址' }[f.targetClass]
        add(sample.fault.ref, 'address', f.targetClass, '目标 · ' + location, ['fault', 'faultDetails'])
      }
    }
  }
  return values
}

/** 按本轮现场冻结核验结果。引用只算直接命中的那一条，不从同样本的另一条引证推导支持。 */
export function checkModelFacts(file: CaseFile, turn: Turn, visible: Set<string>): ModelCheck[] {
  if (!turn.modelNote || !turn.modelRefs?.length) return []
  const result: ModelCheck[] = []
  for (const f of facts(file, turn, visible)) {
    const mismatch = readsAsOpposite(turn.modelNote, f)
    const existing = result.find((row) => row.sample === f.sample && row.ref === f.ref)
    if (existing) {
      existing.observation += ' · ' + f.observation
      existing.mismatch ||= mismatch
    } else
      result.push({
        sample: f.sample,
        ref: f.ref,
        observation: f.observation,
        cited: turn.modelRefs.includes(f.ref),
        mismatch
      })
  }
  return result
}
