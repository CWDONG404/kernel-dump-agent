import assert from 'node:assert/strict'
import test from 'node:test'
import { allowance, exercisePolicy, fresh, practice, simulatedGateway } from '../scripts/v2-harness'
import { Investigator } from '../src/main/v2/agent'
import type { Coverage } from '../src/shared/v2/case'

/** 工具替身保留真实审计行，覆盖空结果、旧引用和部分可读等组合。 */
async function synthetic(outcome: Coverage | 'previous' | 'wrongSample' | 'wrongOp' | 'oldEpoch' | 'noRefs') {
  const { collector, journal, file } = await practice()
  collector.run = async (action, purpose) => {
    const { sample, op } = action
    const coverage =
      outcome === 'absent' || outcome === 'failed' || outcome === 'cancelled' || outcome === 'partial'
        ? outcome
        : 'complete'
    const ref = journal.add(
      outcome === 'wrongSample' ? 'A' : sample,
      {
        op: outcome === 'wrongOp' ? 'open' : op,
        title: op,
        detail: '',
        coverage,
        source: 'replay'
      },
      op
    )
    if (outcome === 'oldEpoch') ref.epoch--
    const refs =
      outcome === 'previous'
        ? [file.samples.find((s) => s.id === sample)!.open!.ref]
        : outcome === 'noRefs'
          ? []
          : [ref.id]
    return { sample, action, purpose, title: op, outcome: '', refs, source: 'replay', ms: 0 }
  }
  return collector
}
test('连续无有效记录的模型动作应在第二轮停止，部分可读仍允许模型复核', async (t) => {
  const srv = await simulatedGateway((packet) => ({
    ...exercisePolicy(packet),
    select: packet.choices.slice(0, 1).map((c) => c.id)
  }))
  t.after(srv.close)
  for (const outcome of [
    'absent',
    'cancelled',
    'failed',
    'noRefs',
    'previous',
    'oldEpoch',
    'wrongSample',
    'wrongOp',
    'partial',
    'complete'
  ] as const) {
    const collector = await synthetic(outcome)
    const agent = new Investigator(collector, { model: srv.model, consent: async () => true })
    const turn = await agent.ask(
      { goal: '请追查 AsterFlt.sys 的反证', scope: 'BC', method: 'model', strategy: 'D3', grant: allowance },
      fresh()
    )
    const readable = outcome === 'partial' || outcome === 'complete'
    assert.equal(turn.calls, readable ? 3 : 2, outcome + ' ' + turn.stop)
    assert.equal(turn.actions, turn.calls)
    if (!readable) assert.match(turn.stop, /连续两轮/)
    assert.equal(collector.file.sends.length, turn.calls)
  }
})

test('本机部分可读的追加证据不应连续被判无进展，完全未获取的记录仍按次止损', async () => {
  for (const outcome of ['absent', 'partial'] as const) {
    const collector = await synthetic(outcome)
    const turn = await new Investigator(collector).ask(
      { scope: 'BC', method: 'local', strategy: 'D3', goal: '继续深入追查' },
      fresh()
    )
    if (outcome === 'absent') {
      assert.equal(turn.actions, 3)
      assert.match(turn.stop, /连续检查/)
    } else {
      assert(turn.actions > 3 && turn.actions <= 8)
      assert.doesNotMatch(turn.stop, /连续检查/)
    }
  }
})
