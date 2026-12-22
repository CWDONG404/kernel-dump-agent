import { ArrowRight, Check, CircleDot, GitPullRequestArrow, ScanSearch, Waypoints } from 'lucide-react'
import type { Evidence, ReviewRound, ReviewTrace } from '../../shared/contracts'
import { seq } from './ui'

const endings = {
  exhausted: '已读完授权范围',
  budget: '达到轮数上限',
  no_match: '没有更多匹配记录',
  finished: '已提交结论'
}

export function RoundList({ steps, items, pick, active }: {
  steps: ReviewRound[]
  items: Evidence[]
  pick?: (id: string) => void
  active?: number
}) {
  return <ol className="rounds">
    {steps.map(step => <li key={step.round} className={step.round === active ? 'current' : ''}>
      <span className="round-number">{step.round.toString().padStart(2, '0')}</span>
      <span className="round-copy"><b>
        {step.tool === 'initial' ? <><CircleDot/>读取起点</> : step.tool === 'trace_reference'
          ? <><ScanSearch/>追踪 <code>{step.reference}</code></> : <><GitPullRequestArrow/>按编号补查</>}
      </b>
      <span className="round-records">
        {!step.addedIds.length && '未找到更多匹配记录'}
        {step.addedIds.map(id => {
          const item = items.find(e => e.id === id)
          const text = seq(id) + ' ' + (item?.title || '')
          return pick ? <button key={id} data-trace={id} onClick={() => pick(id)}>{text}<ArrowRight/></button> : <span key={id}>{text}</span>
        })}
      </span></span>
    </li>)}
  </ol>
}

export function Trace({ trace, items, pick, open = false }: {
  trace: ReviewTrace; items: Evidence[]; pick?: (id: string) => void; open?: boolean
}) {
  const loaded = trace.rounds.reduce((sum, v) => sum + v.addedIds.length, 0)
  return <details className="trace" open={open}>
    <summary>
      <Waypoints/><b>{trace.mode === 'loop' ? '多轮复核' : '单次复核'}</b>
      <span>{trace.rounds.length} 轮 · 已读 {loaded} / {trace.allowedIds.length} 条</span>
    </summary>
    <RoundList steps={trace.rounds} items={items} pick={pick}/>
    <div className="trace-stop"><Check/>{endings[trace.stop]}</div>
  </details>
}
