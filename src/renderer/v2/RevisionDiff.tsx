import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, FileDiff, RefreshCcw, Waypoints } from 'lucide-react'
import { sourceNames, type Judgment } from '../../shared/v2/case'
import { symbolStatus } from '../../shared/v2/symbols'
import {
  compareRevisions,
  type Comparison,
  type RevisionChange,
  type RevisionItem
} from '../../shared/v2/revisions'
import {
  Button,
  Coverage,
  Hint,
  Note,
  PairBadge,
  Refs,
  StrengthBadge,
  Surface,
  SymbolBadge,
  cn,
  stamp,
  useCase
} from './common'

const labels: Record<RevisionChange, string> = {
  outcome: '判断变化',
  facts: '依据更新',
  citation: '引用变化',
  same: '保持原判',
  new: '新增',
  absent: '本版无条目'
}

function Side({ item, version }: { item?: RevisionItem; version: number }) {
  return (
    <div className="diff-side">
      <div className="inline wrap">
        <b className="mono">v{version}</b>
        {item?.pair ? (
          <PairBadge kind={item.pair} />
        ) : item?.strength ? (
          <StrengthBadge value={item.strength} />
        ) : (
          <Hint>无对应判断</Hint>
        )}
      </div>
      {item && (
        <>
          <p>{item.facts[0]?.text}</p>
          <Refs ids={item.refs} limit={4} />
        </>
      )}
    </div>
  )
}

function Changes({ diff, from, to }: { diff: Comparison; from: Judgment; to: Judgment }) {
  const { entries, items, symbols, stable } = diff
  const [all, showAll] = useState(false)
  const [max, more] = useState(20)
  const visible = all ? items : items.filter((x) => x.kind !== 'same')
  const count = entries?.filter((e) => e.cited).length
  return (
    <>
      <div className="diff-summary inline wrap" aria-live="polite">
        <b>
          {diff.changed > 0
            ? diff.changed + ' 项判断变化'
            : stable === items.length
              ? '判断和引用未变'
              : '未改变已有判断类别'}
        </b>
        <small>
          {diff.added.length} 个新引用
          {entries && ' · 期间 ' + entries.length + ' 条记录，' + count + ' 条被后版引用'}
        </small>
        <div className="grow" />
        {!!stable && (
          <label className="inline">
            <input type="checkbox" checked={all} onChange={(e) => showAll(e.target.checked)} />
            显示未变项（{stable}）
          </label>
        )}
      </div>
      {entries === undefined && (
        <Note tone="attention">旧记录缺少可靠的版本边界。本次仅对照两版保存的判断和引用。</Note>
      )}
      {symbols && symbols.length > 0 && (
        <div className="diff-symbols">
          <h4 className="inline">
            <RefreshCcw size={14} />
            期间重载的模块
          </h4>
          {symbols.map((c) => (
            <div className="inline wrap" key={c.ref}>
              <span>{c.target}</span>
              <b className="mono">{c.name}</b>
              <div className="grow" />
              <SymbolBadge value={symbolStatus(c.before)} />
              <ArrowRight size={13} />
              <SymbolBadge value={symbolStatus(c.after)} />
              <Refs ids={[c.ref]} />
            </div>
          ))}
        </div>
      )}
      {visible.map((item) => {
        const lines = item.changes.filter((x) => x.key !== '判断')
        return (
          <section className="diff-item" key={item.key} data-testid={'revision-' + item.key}>
            <div className="inline wrap">
              <h3>{item.subject}</h3>
              <span className={cn('diff-label', item.kind === 'outcome' ? 'purple' : 'neutral')}>
                {labels[item.kind]}
              </span>
              <div className="grow" />
              {item.added.length > 0 && (
                <span className="diff-cited">
                  新增引用 <Refs ids={item.added} limit={4} />
                </span>
              )}
            </div>
            <div className="diff-sides">
              <Side version={from.version} item={item.from} />
              <Side version={to.version} item={item.to} />
            </div>
            {item.dropped.length > 0 && (
              <div className="inline wrap">
                <small>后版不再引用</small>
                <Refs ids={item.dropped} />
              </div>
            )}
            {lines.length > 0 && (
              <details>
                <summary>查看 {lines.length} 项内容差异</summary>
                {lines.map((l) => (
                  <div key={l.key} className="diff-line">
                    <small>{l.key}</small>
                    <div className="diff-sides">
                      <p>{l.before || '—'}</p>
                      <p>{l.after || '—'}</p>
                    </div>
                  </div>
                ))}
              </details>
            )}
          </section>
        )
      })}
      {entries !== undefined && entries.length > 0 && (
        <details className="diff-events" open={visible.length === 0}>
          <summary>期间记录 · {entries.length}</summary>
          <small>按写入顺序保留查询、手工观察和其他操作。新引用可能指向更早的记录。</small>
          {entries.slice(0, max).map(({ row, cited }) => (
            <div key={row.id} className="inline wrap">
              <Refs ids={[row.id]} />
              <span>{row.target === 'all' ? '全案' : row.target}</span>
              <small>{sourceNames[row.source]}</small>
              <strong>{row.title}</strong>
              <div className="grow" />
              {cited && <small>后版引用</small>}
              <Coverage entry={row} />
            </div>
          ))}
          {entries.length > max && (
            <Button size="sm" onClick={() => more(max + 30)}>
              继续显示记录
            </Button>
          )}
        </details>
      )}
      <p className="fine-print">只比较这两版保存的判断。记录先后、引用变化和模块出现顺序均不能单独证明因果。</p>
    </>
  )
}

export function RevisionDiff({ initial }: { initial: number }) {
  const { file, close, go } = useCase()
  const versions = file.judgments
  const [a, setA] = useState(initial)
  const [b, setB] = useState(versions.at(-1)?.version)
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    body.current?.parentElement?.scrollTo(0, 0)
  }, [a, b])
  const from = versions.find((j) => j.version === a) ?? versions.at(-2)
  const to = versions.find((j) => j.version === b) ?? versions.at(-1)
  const diff = useMemo(
    () => (from && to && from.version < to.version ? compareRevisions(file, from, to) : null),
    [file, from, to]
  )
  const option = (j: Judgment) => (
    <option key={j.version} value={j.version}>
      v{j.version} · {j.trigger}
      {j === versions.at(-1) ? ' · 当前' : ''}
    </option>
  )
  return (
    <Surface
      title="判断版本对照"
      sub={from && to ? stamp(from.at) + ' → ' + stamp(to.at) : undefined}
      size="wide"
      icon={FileDiff}
      onClose={close}
      foot={
        <>
          <Button kind="ghost" icon={Waypoints} onClick={() => go('versions')}>
            全部历史
          </Button>
          <Button onClick={close}>完成</Button>
        </>
      }
    >
      {from && to && diff ? (
        <div className="dialog-pad revision-diff" data-testid="revision-diff" ref={body}>
          <div className="diff-pickers">
            <select aria-label="对照起点" value={from.version} onChange={(e) => setA(Number(e.target.value))}>
              {versions.filter((j) => j.version < to.version).map(option)}
            </select>
            <ArrowRight size={16} />
            <select aria-label="对照终点" value={to.version} onChange={(e) => setB(Number(e.target.value))}>
              {versions.filter((j) => j.version > from.version).map(option)}
            </select>
          </div>
          <Changes diff={diff} from={from} to={to} key={from.version + '/' + to.version} />
        </div>
      ) : (
        <div className="dialog-pad">暂无两个可对照的版本。</div>
      )}
    </Surface>
  )
}
