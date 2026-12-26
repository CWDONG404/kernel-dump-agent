import test from 'node:test'
import assert from 'node:assert/strict'
import { fresh } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import { Collector, allowed } from '../src/main/v2/collector'
import { addSample, Journal, newCase, requireSample } from '../src/main/v2/journal'
import { revise } from '../src/main/v2/judgment'
import type { NativeModule } from '../src/shared/v2/native'

/** 两份构造的 0x7E 观测，动作经真实选择与权限验证，采集结果由内存替身提供。 */
function scene() {
  const file = newCase('合成访问目标'),
    journal = new Journal(file)
  for (const index of [0, 1]) {
    const s = addSample(file, { name: '', path: '', stamp: '', sha256: '', bytes: 0, modified: 0 })
    const record = (op: string) =>
      journal.add(s.id, { op, title: op, source: 'dbgeng', coverage: 'complete', detail: '' }, op).id
    s.status = 'ready'
    const base = '0xffff900000001000',
      target = '0xffff900000003000'
    s.open = {
      ref: record('open'),
      value: {
        architecture: 'x64',
        code: 0x7e,
        dumpClass: 'Small',
        processors: 1,
        build: 22621,
        loaded: 3,
        unloaded: 0,
        symbolPath: '',
        args: ['0xc0000005', base, '0x40', '0x50']
      }
    }
    function module(id: number, name: string, base: string): NativeModule {
      return {
        name,
        id: 'm' + id,
        index: id,
        loaded: true,
        base,
        end: '0x' + (BigInt(base) + 0x1000n).toString(16),
        size: 0x1000,
        timestamp: 12,
        checksum: 34,
        attempted: false,
        symbolType: '',
        symbolState: 'deferred'
      }
    }
    s.modules = [
      module(0, 'ntoskrnl.exe', '0xffff900000005000'),
      module(1, 'WriteSite.sys', base),
      module(2, 'TargetOnly.sys', target)
    ]
    const ref = record('modules')
    s.moduleCoverage = 'complete'
    s.moduleRefs = { m0: ref, m1: ref, m2: ref }
    s.fault = {
      ref: record('fault'),
      value: {
        mapping: 'unique',
        moduleId: 'm1',
        ip: base,
        exceptionCode: '0xc0000005',
        rva: '0x0',
        exceptionAddress: base,
        exceptionRecord: 'match',
        contextIP: 'match',
        access: 'write',
        accessAddress: index === 0 ? target : '0x0'
      }
    }
  }
  revise(file, '初查')
  const collector = new Collector(journal)
  collector.run = async (action, purpose) => {
    const s = requireSample(file, action.sample),
      op = action.op
    allowed(s, action, false)
    const ok = op === 'faultDetails'
    const event = journal.add(
      s.id,
      {
        op,
        title: op,
        source: 'dbgeng',
        detail: '',
        coverage: ok ? (s.id === 'A' ? 'partial' : 'complete') : 'failed'
      },
      op
    )
    if (ok) {
      s.fault = {
        ref: event.id,
        value: {
          ...s.fault!.value,
          detailed: true,
          ...(s.id === 'A'
            ? ({
                targetClass: 'kernel',
                targetMapping: 'unique',
                targetModuleId: 'm2',
                targetPage: 'unavailable'
              } as const)
            : ({ targetClass: 'zero', targetMapping: 'missing', targetPage: 'not_checked' } as const))
        }
      }
    }
    return { sample: s.id, action, title: op, outcome: '', purpose, source: 'new', refs: [event.id], ms: 0 }
  }
  const investigator = new Investigator(collector)
  return {
    file,
    ask: (goal: string) => investigator.ask({ scope: 'AB', method: 'local', strategy: 'D3', goal }, fresh())
  }
}

test('明确核对访问目标只追加必要的两份细项，分别交代覆盖，已有结果直接复用', async () => {
  const { file, ask } = scene()
  const question = '请检查这两份转储的访问目标'
  const turn = await ask(question)
  assert.deepEqual(
    turn.steps.map((step) => step.sample + '.' + step.action?.op),
    ['A.faultDetails', 'B.faultDetails']
  )
  assert.doesNotMatch(turn.stop, /连续|用完/)
  assert.match(turn.answer, /A · .*TargetOnly\.sys.*(?:字节|不可读)/)
  assert.match(turn.answer, /B · .*零地址/)
  assert(file.samples.every((s) => turn.refs.includes(s.fault!.ref)))
  const again = await ask(question)
  assert.equal(again.actions, 0)
  assert.match(again.answer, /TargetOnly\.sys/)
  assert(file.samples.every((s) => again.refs.includes(s.fault!.ref)))
})

test('不支持追加的现场逐一指出，不能替换成其他检查或静默遗漏', async () => {
  const { file, ask } = scene()
  file.samples[0]!.fault!.value.contextIP = 'mismatch'
  const turn = await ask('请检查这两份转储的访问目标')
  assert.deepEqual(
    turn.steps.map((step) => step.sample + '.' + step.action?.op),
    ['B.faultDetails']
  )
  assert.match(turn.answer, /A · .*冲突/)
  assert.match(turn.answer, /B · .*零地址/)
  assert.doesNotMatch(turn.answer, /TargetOnly\.sys/)
})

test('开放式追查反证仍保留合法的线程或类型调查', async () => {
  const { ask } = scene()
  const turn = await ask('请检查访问目标，并主动寻找反证')
  assert(turn.steps.some((step) => step.action?.op === 'threads'))
  assert(turn.actions <= 8)
})

test('同一异常里明确区分被访问映像和执行位置，点名复问不偷换目标', async () => {
  const { file, ask } = scene()
  const initial = await ask('检查 TargetOnly.sys 是访问目标吗？')
  assert.deepEqual(
    initial.steps.map((st) => st.action?.op),
    ['faultDetails', 'faultDetails']
  )
  assert.match(initial.answer, /A · TargetOnly\.sys.*访问目标/)
  assert.match(initial.answer, /B · .*零地址/)
  assert.doesNotMatch(initial.answer, /WriteSite\.sys/)
  assert(!initial.hypotheses.some((h) => h.verdict === 'supported'))
  const follow = await ask('为什么是 WriteSite.sys？')
  assert.equal(follow.actions, 0)
  assert.match(follow.answer, /WriteSite\.sys.*指令地址/)
  assert.doesNotMatch(follow.answer, /TargetOnly\.sys/)
  assert(follow.hypotheses.every((h) => h.verdict === 'supported' && h.support.length > 0))
  file.samples[0]!.fault!.value.contextIP = 'mismatch'
  const clash = await ask('WriteSite.sys 会是受害者吗？')
  assert.match(clash.answer, /A · WriteSite\.sys.*冲突/)
  assert(clash.hypotheses.some((h) => h.title.startsWith('A') && h.verdict === 'blocked'))
})

test('撤回符号环境后旧现场不执行任何访问目标动作，也不能继续作为查询依据', async () => {
  const { file, ask } = scene()
  file.samples[0]!.symbolSnapshot = { ref: 'E999', reason: '合成撤销' }
  const turn = await ask('请检查这两份转储的访问目标')
  assert.deepEqual(
    turn.steps.map((step) => step.sample + '.' + step.action?.op),
    ['B.faultDetails']
  )
  assert.match(turn.answer, /A · .*未完成/)
  assert(!turn.refs.includes(file.samples[0]!.fault!.ref))
})
