import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Boxes,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  CloudDownload,
  FileCheck2,
  FileKey2,
  FolderPlus,
  History,
  Layers3,
  Play,
  RefreshCw,
  ScanSearch,
  Search,
  ShieldCheck,
  SquareTerminal,
  X
} from 'lucide-react'
import {
  formatSize,
  sourceNames,
  symbolNames,
  type Action,
  type Evidence,
  type Sample,
  type Target
} from '../../shared/v2/case'
import { canFaultDetails, canPowerDetails, isInPage } from '../../shared/v2/operation'
import type { NativeModule } from '../../shared/v2/native'
import { importantModules, reusableRoots, symbolStatus } from '../../shared/v2/symbols'
import { lookupDestination, pdbIdentity, type RawRecord } from './evidence-view'
import './styles/evidence.css'
import {
  type Tone,
  Badge,
  Button,
  Block,
  Coverage,
  Empty,
  Field,
  Hint,
  hour,
  Note,
  Refs,
  stamp,
  Surface,
  Switch,
  SymbolBadge,
  useCase,
  when
} from './common'

function KeyLine({ title, value }: { title: string; value?: string | number }) {
  return (
    <>
      <dt>{title}</dt>
      <dd className="mono">{value ?? '未提供'}</dd>
    </>
  )
}
function RecordedFields({ rows }: { rows: [string, string | number | undefined][] }) {
  const missing = rows.filter(([, value]) => value === undefined || value === '')
  return (
    <>
      <dl>
        {rows.map(([title, value]) =>
          value !== undefined && value !== '' ? <KeyLine key={title} title={title} value={value} /> : null
        )}
      </dl>
      {!!missing.length && (
        <details className="unrecorded-fields">
          <summary>未记录字段 · {missing.length}</summary>
          <p>{missing.map(([title]) => title).join('、')}</p>
        </details>
      )}
    </>
  )
}
const yes = (v?: boolean) => (v === undefined ? '未核实' : v ? '可用' : '未检出')
function impact(m: NativeModule) {
  if (symbolStatus(m) === 'no_identity')
    return '缺少预期 CodeView 标识。请添加含同一构建映像和 PDB 的目录，核实 GUID 和 Age 后再查询类型。'
  if (m.symbolState === 'matched')
    return m.hasTypes
      ? '已核实标识并检测到类型信息。具体字段仍需查询，对象值还取决于转储覆盖。'
      : '已核实文件身份，不能据此断定含私有类型、源行或特定字段。'
  if (m.symbolState === 'mismatch') return '检测到标识冲突。不能使用本次符号的函数、类型或偏移解释现场。'
  if (m.symbolState === 'exports') return '可使用已核验的具名导出。内部函数、局部变量和完整类型布局尚不可用。'
  if (m.symbolState === 'unloaded') return '这是卸载历史，不用于当前指令地址归属。'
  return '模块范围仍有定位价值。内部函数、类型与字段目前没有可靠的 PDB 支持。'
}
function PdbSummary({ m, s }: { m: NativeModule; s: Sample }) {
  const filename = m.pdbPath?.split(/[\\/]/).at(-1)?.trim()
  const same = (p: string) => p.toLowerCase() === m.source?.toLowerCase()
  const privateIndex = s.roots.findIndex(same)
  const source =
    m.source === '合成符号集'
      ? '合成符号集'
      : s.publicRoots?.some(same)
        ? '公共缓存'
        : privateIndex >= 0
          ? '本地目录 ' + (privateIndex + 1)
          : '来源待核'
  const note =
    symbolStatus(m) === 'no_identity'
      ? '请补同构建映像'
      : m.symbolState === 'matched'
        ? source + ' · ' + (m.hasTypes ? '含类型' : '类型待查')
        : m.symbolState === 'exports'
          ? '仅具名导出'
          : m.symbolState === 'mismatch'
            ? '拒用错误标识'
            : !m.loaded
              ? '仅卸载记录'
              : m.symbolState === 'deferred' || m.symbolState === 'not_attempted'
                ? '尚未实测'
                : m.symbolState === 'unverified'
                  ? '身份待核实'
                  : '缺少类型支持'
  return (
    <div title={impact(m)}>
      <span className="mono">{filename ?? (m.pdbName ? '期望 ' + m.pdbName : '未取得文件名')}</span>
      <small>{note}</small>
    </div>
  )
}
export function ModuleView({ id, target }: { id?: string; target?: Target }) {
  const { sample, file, close, busy, modal, send } = useCase()
  const s = target ? file.samples.find((x) => x.id === target) : sample
  const m = s?.modules.find((m) => m.id === id)
  if (!s || !m)
    return (
      <Surface title="模块记录" onClose={close}>
        <Empty title="此模块当前不可用" detail="请重新检查样本和符号环境。" />
      </Surface>
    )
  const changes = s.symbols.filter((x) => x.moduleId === m.id)
  const tests = s.lookups.filter((l) => l.value.moduleId === m.id)
  const pdb = pdbIdentity(m, !!file.replay, !!s.symbolSnapshot)
  const active = pdb.verified && !s.symbolSnapshot
  return (
    <Surface
      drawer
      title={m.name}
      icon={Boxes}
      sub={'样本 ' + s.id + ' · ' + m.id + ' · 符号代 ' + s.epoch}
      onClose={close}
      foot={
        <>
          <Refs ids={[s.moduleRefs[m.id]]} />
          <div className="grow" />
          {m.loaded && !file.replay && (
            <>
              <Button
                icon={RefreshCw}
                disabled={busy}
                onClick={() => send({ op: 'reload', sample: s.id, moduleId: m.id })}
              >
                重新加载
              </Button>
              <Button
                kind="solid"
                icon={ScanSearch}
                disabled={busy || !!s.symbolSnapshot}
                onClick={() => modal('tool', m.id, s.id)}
              >
                查询字段
              </Button>
            </>
          )}
        </>
      }
    >
      <div className="form-stack module-details">
        <div className="inline">
          <SymbolBadge value={symbolStatus(m)} />
          <span className="mono">{m.symbolType}</span>
          <span className="grow" />
          {m.loaded ? '已加载映像' : '已卸载映像'}
        </div>
        <Note tone={active ? 'ok' : m.symbolState === 'mismatch' ? 'bad' : 'attention'}>
          {s.symbolSnapshot?.reason ?? (m.symbolState === 'matched' && !pdb.verified
            ? '原记录标为已匹配，现有信息不足以独立核对实际加载文件。'
            : impact(m))}
          {m.reason && <p>{m.reason}</p>}
        </Note>
        <Block title="PDB 身份与来源" icon={FingerprintIcon}>
          <div data-testid="pdb-identity">
            <div className="pdb-loading">
              <strong>{pdb.loading}</strong>
              {pdb.notice && <p>{pdb.notice}</p>}
            </div>
            <RecordedFields rows={[
              ['期望文件', m.pdbName],
              ['标识来源', m.expectedFrom],
              ['期望 GUID / Age', pdb.expected],
              ['候选 GUID / Age', pdb.candidate],
              ['实际 GUID / Age', pdb.actual],
              ['信息流 / DBI Age',
                m.actualPdbInfoAge !== undefined || m.actualPdbDbiAge !== undefined
                  ? (m.actualPdbInfoAge ?? '?') + ' / ' + (m.actualPdbDbiAge ?? '?')
                  : undefined],
              ['候选文件', m.candidatePdbPath],
              ['实际文件', m.pdbPath],
              ['命中根目录', m.source]
            ]} />
          </div>
        </Block>
        <Block title="映像范围" icon={Layers3}>
          <RecordedFields rows={[
            ['版本', m.version],
            ['版本来源', m.versionFrom],
            ['起始地址', m.base],
            ['结束地址（不含）', m.end],
            ['映像长度', formatSize(m.size)],
            ['PE 时间标记', m.timestamp ? '0x' + m.timestamp.toString(16) : undefined],
            ['映像键', m.imageKey],
            ['PE 候选路径', m.imagePath]
          ]} />
        </Block>
        <Block title="能力和实测" icon={FileCheck2}>
          <div className="capability-grid">
            {(
              [
                ['类型', m.hasTypes],
                ['行号', m.hasLines],
                ['全局符号', m.hasGlobals],
                ['公共符号', m.hasPublics]
              ] as const
            ).map(([k, v]) => (
              <div key={k}>
                <small>{k}</small>
                <strong className={v ? 'ok' : ''}>{yes(v)}</strong>
              </div>
            ))}
          </div>
          {m.namedExports !== undefined && <p className="quiet">PE 声明 {m.namedExports} 个具名导出</p>}
          {tests.map((l) => (
            <div className="lookup-row" key={l.ref}>
              <code>
                {l.value.name}
                {l.value.field ? '.' + l.value.field : ''}
              </code>
              <small>
                {l.value.address ??
                  (l.value.offset !== undefined ? '偏移 ' + l.value.offset : '长度 ' + l.value.size)}
              </small>
              <Refs ids={[l.ref]} />
            </div>
          ))}
        </Block>
        {changes.length > 0 && (
          <Block title="最近核验" icon={History}>
            {changes
              .slice()
              .reverse()
              .map((c) => (
                <div className="change-line" key={c.ref}>
                  <b>
                    {c.before ? symbolNames[c.before.symbolState] + ' → ' : ''}
                    {c.status}
                  </b>
                  <Refs ids={[c.ref]} />
                  <p>{c.detail}</p>
                </div>
              ))}
          </Block>
        )}
      </div>
    </Surface>
  )
}
const FingerprintIcon = FileKey2

function SymbolEnvironment({ s }: { s: Sample }) {
  const { file, state, send, busy, modal } = useCase()
  const alternatives = reusableRoots(file.samples, s)
  return (
    <div className="symbol-config">
      {file.lab ? (
        <Note>
          实读演练使用本机生成的合成转储，不接入外部符号。导入自己的转储后可添加 PDB、目录或查询微软公共符号。
        </Note>
      ) : file.replay ? (
        <Note>练习中的 PDB 和标识均为合成记录。导入本机转储后可管理符号来源、验证字段并重载。</Note>
      ) : (
        <>
          <div className="inline wrap">
            <Button
              disabled={busy}
              icon={FolderPlus}
              size="sm"
              onClick={() => send({ op: 'addRoot', sample: s.id })}
            >
              添加目录
            </Button>
            <Button
              disabled={busy}
              size="sm"
              icon={FileKey2}
              aria-describedby="pdb-choice-scope"
              onClick={() => send({ op: 'addPdb', sample: s.id })}
            >
              选择 PDB
            </Button>
            <Button
              disabled={busy}
              size="sm"
              icon={CloudDownload}
              onClick={() => send({ op: 'download', sample: s.id })}
            >
              微软公共符号
            </Button>
            <div className="grow" />
            <Button
              disabled={busy}
              icon={RefreshCw}
              size="sm"
              kind="soft"
              onClick={() => send({ op: 'reload', sample: s.id })}
            >
              重载关键模块
            </Button>
          </div>
          <small className="pdb-choice-scope" id="pdb-choice-scope" data-testid="pdb-choice-scope">
            所选 PDB 核验通过后，会将<b>所在目录</b>加入样本 {s.id} 的搜索路径首位并重载。缺目标标识时，请添加含同构建映像的目录。
          </small>
          {!state.dia && (
            <Note tone="attention">
              基础版可核对映像及符号标识。解析 PDB 内的类型和字段需要 DIA。
              <button className="link" onClick={() => modal('settings', 'runtime')}>
                开发者选装
              </button>
            </Note>
          )}
          <div className="root-list">
            {!s.roots.length && !s.publicSymbols && (
              <small>当前仅使用转储内容。添加匹配构建的本地符号目录，或按需预览公共查询。</small>
            )}
            {s.roots.map((r, i) => (
              <div key={r} className="inline">
                <span>{i + 1}</span>
                <code>{r}</code>
                <div className="grow" />
                <Button
                  disabled={busy}
                  icon={X}
                  kind="ghost"
                  size="xs"
                  title="移除路径并重载"
                  onClick={() => send({ op: 'removeRoot', index: i, sample: s.id })}
                />
              </div>
            ))}
            {alternatives.length > 0 && (
              <details className="root-choices" key={s.id}>
                <summary>从同案样本复用目录 · {alternatives.length}</summary>
                {alternatives.map(({ source, sourceEpoch, index, path }) => (
                  <div key={path} className="inline">
                    <span>
                      {source} · {index + 1}
                    </span>
                    <code>{path}</code>
                    <div className="grow" />
                    <Button
                      kind="soft"
                      size="xs"
                      disabled={busy || s.roots.length >= 20 || !s.open}
                      onClick={() =>
                        send({
                          op: 'reuseRoot',
                          caseId: file.id,
                          sample: s.id,
                          source,
                          sourceEpoch,
                          index,
                          epoch: s.epoch
                        })
                      }
                    >
                      复用到 {s.id}
                    </Button>
                  </div>
                ))}
              </details>
            )}
            {!!s.publicRoots?.length && (
              <Switch
                label="使用已核实的公共缓存"
                disabled={busy}
                checked={s.publicSymbols}
                onChange={(enabled) => send({ op: 'cache', enabled, sample: s.id })}
                detail="只从本机缓存读取，不自动联网"
              />
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function Symbols() {
  const { sample: s, modal, file, busy, raw } = useCase()
  const [environment, toggle] = useState(!file.replay)
  const [q, search] = useState('')
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState<'index' | 'name' | 'status'>('index')
  const [limit, setLimit] = useState(90)
  useEffect(() => setLimit(90), [s.id, filter, q])
  const all = s.modules
  const focus = new Set(importantModules(s))
  const matchedFocus = all.filter((m) => focus.has(m.id) && m.symbolState === 'matched').length
  const hits = all.filter((m) => m.symbolState === 'matched').length
  const unresolved = ['no_identity', 'not_found', 'error', 'mismatch', 'unverified', 'exports']
  const fail = all.filter((m) => unresolved.includes(m.symbolState)).length
  const delayed = all.filter((m) => m.symbolState === 'deferred' || m.symbolState === 'not_attempted').length
  const rows = all
    .filter(
      (m) =>
        (filter === 'all' ||
          (filter === 'key' && focus.has(m.id)) ||
          (filter === 'issues' && unresolved.includes(m.symbolState)) ||
          (filter === 'delayed' && ['deferred', 'not_attempted'].includes(m.symbolState)) ||
          symbolStatus(m) === filter) &&
        [m.name, m.moduleName, m.version, m.base, m.end, m.pdbGuid, m.pdbPath, m.pdbName, m.pdbKey, m.source]
          .join(' ')
          .toLowerCase()
          .includes(q.trim().toLowerCase())
    )
    .sort((a, b) =>
      sort === 'index'
        ? a.index - b.index
        : sort === 'name'
          ? a.name.localeCompare(b.name)
          : a.symbolState.localeCompare(b.symbolState)
    )
  if (!s.open) return <Empty title="没有可核对的模块" detail="先恢复转储的初查记录。" />
  const stats: [string, string, number, Tone][] = [
    ['all', '全部模块', all.length, 'neutral'],
    ['matched', '已匹配', hits, 'ok'],
    ['issues', '异常或受限', fail, 'attention'],
    ['delayed', '延迟或未尝试', delayed, 'info']
  ]
  return (
    <div className="scroll page-content symbols-page" data-testid="symbols">
      <div className="symbol-metrics">
        {stats.map(([k, t, n, tone]) => (
          <button key={k} onClick={() => setFilter(k)} className={filter === k ? 'active' : ''}>
            <small>
              <i className={'dot ' + tone} />
              {t}
            </small>
            <b>{n}</b>
          </button>
        ))}
      </div>
      {focus.size > 0 && (
        <div className="inline wrap key-coverage" data-testid="key-coverage">
          <span>关键模块 PDB</span>
          <b>
            {matchedFocus} / {focus.size} 已匹配
          </b>
          <span className="key-track" aria-hidden>
            {Array.from(focus, (id) => (
              <i key={id} className={all.find((m) => m.id === id)?.symbolState === 'matched' ? 'hit' : ''} />
            ))}
          </span>
          <span className="grow" />
          <button
            className="link"
            title="按内核、异常位置、请求栈和各调用栈前八帧筛选，最多十二个已加载映像"
            onClick={() => {
              search('')
              setFilter(filter === 'key' ? 'all' : 'key')
            }}
          >
            {filter === 'key' ? '恢复全部' : '只看关键模块'}
          </button>
        </div>
      )}
      <div className="environment">
        <button className="env-title" aria-expanded={environment} onClick={() => toggle(!environment)}>
          <ShieldCheck size={17} />
          <strong>符号环境</strong>
          <span>
            {file.replay ? '合成快照' : s.publicSymbols ? '已核实缓存' : '离线'} · {s.roots.length} 个本地目录 · 第{' '}
            {s.epoch} 代
          </span>
          <div className="grow" />
          {environment ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        {environment && <SymbolEnvironment s={s} />}
      </div>
      {s.symbols.length > 0 && (
        <details className="symbol-change">
          <summary>查看最近核验变化 · {s.symbols.length}</summary>
          {s.symbols
            .slice()
            .reverse()
            .map((c) => (
              <div className="change-line" key={c.ref}>
                <b>{(c.after ?? c.before)?.name}</b>
                <span>
                  {c.before ? symbolNames[c.before.symbolState] + ' → ' : ''}
                  {c.status}
                </span>
                <Refs ids={[c.ref]} />
                <p>{c.detail}</p>
              </div>
            ))}
        </details>
      )}
      {s.moduleCoverage !== 'complete' && (
        <Note tone="attention">
          模块清单不完整，当前只列出已取得的数据。
          <button
            className="link"
            onClick={() => {
              const e = file.evidence.findLast((e) => e.target === s.id && e.op === 'modules')
              if (e) raw(e.id)
            }}
          >
            查看模块采集
          </button>
        </Note>
      )}
      <div className="list-toolbar">
        <label className="search-input">
          <Search size={15} />
          <input
            placeholder="模块、地址、PDB 或标识"
            aria-label="查找模块"
            value={q}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <select aria-label="符号状态" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="all">所有状态</option>
          <option value="issues">异常或受限</option>
          {!!focus.size && <option value="key">关键模块</option>}
          <option value="delayed">延迟或未尝试</option>
          {Object.entries(symbolNames).map(([v, t]) => (
            <option key={v} value={v}>
              {t}
            </option>
          ))}
        </select>
        <Button
          kind="ghost"
          size="sm"
          icon={ScanSearch}
          onClick={() => modal('tool', undefined, s.id)}
          disabled={busy}
        >
          只读查询
        </Button>
      </div>
      {!!rows.length ? (
        <div className="module-table">
          <div className="module-row heading">
            <button onClick={() => setSort(sort === 'name' ? 'index' : 'name')}>
              映像与版本 <ChevronsUpDown size={13} />
            </button>
            <span title="起始地址包含在内，结束地址不含">加载范围 [起，止)</span>
            <button onClick={() => setSort(sort === 'status' ? 'index' : 'status')}>
              符号状态 <ChevronsUpDown size={13} />
            </button>
            <span>PDB 文件与能力</span>
            <span />
          </div>
          {rows.slice(0, limit).map((m) => (
            <button
              key={m.id}
              className="module-row"
              data-testid={'module-' + m.id}
              onClick={() => modal('module', m.id, s.id)}
            >
              <div>
                <b className="mono">{m.name}</b>
                <small>{m.version ?? '版本未知'}</small>
              </div>
              <div className="mono">
                <span>{m.base}</span>
                <small>{m.end}</small>
              </div>
              <div>
                <SymbolBadge value={symbolStatus(m)} />
              </div>
              <PdbSummary m={m} s={s} />
              <ChevronRight size={14} />
            </button>
          ))}
          {rows.length > limit && (
            <Button onClick={() => setLimit(limit + 100)}>继续显示 · 余 {rows.length - limit} 个</Button>
          )}
        </div>
      ) : (
        <Empty
          title="没有符合条件的模块"
          detail="更改搜索词或放宽符号状态筛选。"
          action={
            <Button
              onClick={() => {
                setFilter('all')
                search('')
              }}
            >
              重置筛选
            </Button>
          }
        />
      )}
    </div>
  )
}

export function Records() {
  const { file, scope, raw, modal, sample, busy } = useCase()
  const [q, search] = useState('')
  const [type, choose] = useState('')
  const [limit, setLimit] = useState(80)
  const [ascending, setAsc] = useState(false)
  const rows = file.evidence.filter((e) => {
    if (scope !== 'all' && e.target !== scope && e.target !== 'all') return false
    if (type === 'missing' && e.coverage === 'complete') return false
    if (type && type !== 'missing' && e.source !== type) return false
    return [e.title, e.id, e.op, e.detail, e.purpose].join(' ').toLowerCase().includes(q.trim().toLowerCase())
  })
  if (!ascending) rows.reverse()
  return (
    <div className="scroll page-content records" data-testid="records">
      <div className="list-toolbar">
        <label className="search-input">
          <Search size={15} />
          <input
            value={q}
            onChange={(e) => search(e.target.value)}
            placeholder="记录编号、操作或摘要"
            aria-label="搜索记录"
          />
        </label>
        <select value={type} onChange={(e) => choose(e.target.value)} aria-label="筛选记录">
          <option value="">全部来源</option>
          <option value="missing">不完整与失败</option>
          {Object.entries(sourceNames).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        <Button
          kind="soft"
          icon={SquareTerminal}
          disabled={busy}
          onClick={() => modal('tool', undefined, sample.id)}
        >
          只读工具
        </Button>
      </div>
      <div className="list-info">
        <span>
          共 {rows.length} 条 · {formatSize(rows.reduce((n, e) => n + e.bytes, 0))}
        </span>
        <button className="link" onClick={() => setAsc(!ascending)}>
          {ascending ? '最早优先' : '最新优先'} <ChevronsUpDown size={13} />
        </button>
      </div>
      {!rows.length ? (
        <Empty title="未找到相符记录" detail="可以切换样本、清除搜索词或更改来源。" />
      ) : (
        <div className="record-list">
          {rows.slice(0, limit).map((e) => (
            <button className="record" key={e.id} onClick={() => raw(e.id)}>
              <Badge id={e.target} />
              <div className="grow">
                <div className="inline wrap">
                  <b>{e.title}</b>
                  <span className="eid mono">{e.id}</span>
                  <Coverage entry={e} />
                  <div className="grow" />
                  <time>{hour(e.at, true)}</time>
                </div>
                <p>{e.detail}</p>
                <small>
                  {sourceNames[e.source]} · {e.op} · {formatSize(e.bytes)}{' '}
                  {e.elapsedMs > 0 && ' · ' + when(e.elapsedMs)}
                  {e.replaces && ' · 复查 ' + e.replaces}
                </small>
              </div>
              <ChevronRight size={16} />
            </button>
          ))}
        </div>
      )}
      {rows.length > limit && (
        <Button onClick={() => setLimit(limit + 80)}>加载后续记录 · 余 {rows.length - limit} 条</Button>
      )}
    </div>
  )
}

export function RawPanel({ ids, onClose }: { ids: string; onClose: () => void }) {
  const { file, modal, go, busy } = useCase()
  const list = ids
    .split(',')
    .map((id) => file.evidence.find((e) => e.id === id))
    .filter((e): e is Evidence => !!e)
  const [id, seek] = useState(list[0]?.id)
  const [record, fill] = useState<RawRecord>()
  const [notice, setNotice] = useState('')
  const [q, setQ] = useState('')
  const [index, at] = useState(0)
  const [reveal, setReveal] = useState(false)
  const [offset, page] = useState(0)
  const view = useRef<HTMLPreElement>(null)
  const e = file.evidence.find((e) => e.id === id)
  const linked = file.evidence.filter((row) => row.replaces === e?.id || row.id === e?.replaces)
  const send = file.sends.find((x) => x.ref === e?.id)
  const canDisplay = e?.source !== 'model' || reveal
  const content =
    record && canDisplay && record.caseId === file.id && record.ref === e?.id && record.digest === e.digest
      ? record.text
      : ''
  const lookup = useMemo(() => lookupDestination(file, e, record), [file, e, record])
  useEffect(() => {
    let live = true
    fill(undefined)
    setNotice('')
    page(0)
    at(0)
    setQ('')
    if (e && canDisplay)
      window.kda
        .raw(file.id, e.id)
        .then((text) => {
          if (live) fill({ caseId: file.id, ref: e.id, digest: e.digest, text })
        })
        .catch(() => {
          if (live) setNotice('原始证据完整性或案件范围核对失败，无法显示。')
        })
    return () => {
      live = false
    }
  }, [file.id, id, e?.digest, canDisplay])
  // 大输出分片显示，搜索覆盖整个原文。搜索范围与单次渲染范围独立。
  const chunks = useMemo(() => {
    const slices = [0]
    while (slices.at(-1)! + 16384 < content.length) {
      const pos = slices.at(-1)! + 16384
      const newline = content.lastIndexOf('\n', pos)
      slices.push(
        newline > slices.at(-1)! + 8192 ? newline + 1 : /[\uDC00-\uDFFF]/.test(content[pos] ?? '') ? pos - 1 : pos
      )
    }
    return slices
  }, [content])
  const matches = useMemo(() => {
    const hits: number[] = []
    if (!q) return hits
    const needle = q.toLowerCase(),
      text = content.toLowerCase()
    let cursor = 0
    while (hits.length < 10001) {
      const i = text.indexOf(needle, cursor)
      if (i < 0) break
      hits.push(i)
      cursor = i + needle.length
    }
    return hits
  }, [q, content])
  const cursor = matches[index] ?? -1
  useEffect(() => {
    if (cursor >= 0)
      page(
        Math.max(
          0,
          chunks.findLastIndex((n) => n <= cursor)
        )
      )
  }, [cursor, chunks])
  useEffect(() => {
    const el = view.current
    if (!el) return
    el.scrollTop = 0
    el.querySelector('mark')?.scrollIntoView({ block: 'center' })
  }, [cursor, offset, content])
  const start = chunks[offset] ?? 0,
    end = chunks[offset + 1] ?? content.length
  const selected = cursor >= start && cursor < end
  function goto(value: string) {
    seek(value)
    setReveal(false)
    page(0)
  }
  const next = (n: number) => {
    if (matches.length) at((index + n + matches.length) % matches.length)
  }
  return (
    <Surface
      title={'证据记录 · ' + (id ?? '')}
      sub={e?.title}
      icon={SquareTerminal}
      onClose={onClose}
      drawer
      size="wide"
      foot={
        <>
          <small className="quiet">
            {offset + 1} / {chunks.length} 段 · {formatSize(e?.bytes ?? 0)} ·{' '}
            {file.replay ? '合成回放' : file.lab ? '合成实读' : '本案原文'}
          </small>
          <div className="grow" />
          <Button icon={ChevronLeft} title="上一段" disabled={!offset} onClick={() => page(offset - 1)} />
          <Button
            icon={ChevronRight}
            title="下一段"
            disabled={offset + 1 >= chunks.length}
            onClick={() => page(offset + 1)}
          />
          <Button onClick={onClose}>返回调查</Button>
        </>
      }
    >
      {!e ? (
        <Empty title="未找到记录" detail="案件可能已经变化。" />
      ) : (
        <div className="raw-layout">
          {list.length > 1 && (
            <div className="segmented multi-refs">
              {list.map((row) => (
                <button className={row.id === id ? 'selected' : ''} key={row.id} onClick={() => goto(row.id)}>
                  {row.id}
                </button>
              ))}
            </div>
          )}
          <div className="inline wrap raw-tags">
            <Badge id={e.target} />
            <Hint>{sourceNames[e.source]}</Hint>
            <Coverage entry={e} />
            <code>{e.op}</code>
            <div className="grow" />
            <time>
              {stamp(e.at)} · {when(e.elapsedMs)}
            </time>
          </div>
          <div className="raw-text">
            <p>{e.detail}</p>
            {e.purpose && <small>{e.purpose}</small>}
          </div>
          {lookup && (
            <div className="lookup-context" data-testid="lookup-context">
              <div>
                <strong>
                  样本 {lookup.target}{lookup.module && ' · ' + lookup.module.name} · 符号第 {lookup.epoch} 代
                </strong>
                {lookup.query && <code>{lookup.query}</code>}
                {lookup.notice && <small>{lookup.notice}</small>}
              </div>
              <Button
                size="sm"
                kind="soft"
                icon={Boxes}
                disabled={busy}
                data-testid="lookup-symbols"
                onClick={() => {
                  onClose()
                  if (lookup.module) modal('module', lookup.module.id, lookup.target)
                  else go('symbols', lookup.target)
                }}
              >
                {lookup.module ? '查看该模块符号' : '打开样本 ' + lookup.target + ' 符号中心'}
              </Button>
            </div>
          )}
          <details className="integrity">
            <summary>完整性与来源</summary>
            <dl>
              <KeyLine title="SHA-256" value={e.digest} />
              <KeyLine title="符号代" value={e.epoch} />
              <KeyLine title="调试实例" value={e.instance} />
              {send && (
                <>
                  <KeyLine title="发送端点" value={send.request.endpoint} />
                  <KeyLine title="请求状态" value={send.status} />
                  <KeyLine title="HTTP" value={send.receipt?.httpStatus ?? undefined} />
                  <KeyLine title="Token" value={send.receipt?.usage.totalTokens ?? undefined} />
                </>
              )}
            </dl>
          </details>
          {linked.length > 0 && (
            <div className="inline wrap">
              <small>相关版本</small>
              {linked.map((row) => (
                <button className="ref" key={row.id} onClick={() => goto(row.id)}>
                  {row.id}
                </button>
              ))}
            </div>
          )}
          {!canDisplay ? (
            <Note tone="attention">
              发送正文可能包含已授权的敏感字段。
              <button className="link" onClick={() => setReveal(true)}>
                查看实际请求
              </button>
            </Note>
          ) : (
            <>
              <div className="inline raw-search">
                <label className="search-input">
                  <Search size={14} />
                  <input
                    placeholder="在完整原文中查找"
                    value={q}
                    maxLength={160}
                    onChange={(ev) => {
                      setQ(ev.target.value)
                      at(0)
                    }}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter') next(ev.shiftKey ? -1 : 1)
                    }}
                  />
                  {q && (
                    <small>
                      {matches.length ? index + 1 : 0} / {matches.length > 10000 ? '10000+' : matches.length}
                    </small>
                  )}
                </label>
                <Button
                  icon={ChevronLeft}
                  size="sm"
                  title="上一处"
                  disabled={!matches.length}
                  onClick={() => next(-1)}
                />
                <Button
                  icon={ChevronRight}
                  size="sm"
                  title="下一处"
                  disabled={!matches.length}
                  onClick={() => next(1)}
                />
              </div>
              {notice ? (
                <Note tone="bad">{notice}</Note>
              ) : (
                <pre className="raw-code scroll" data-testid="raw-content" ref={view}>
                  {selected ? (
                    <>
                      {content.slice(start, cursor)}
                      <mark>{content.slice(cursor, cursor + q.length)}</mark>
                      {content.slice(cursor + q.length, end)}
                    </>
                  ) : (
                    content.slice(start, end) || '读取中…'
                  )}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </Surface>
  )
}

export function ToolView({ moduleId, target }: { moduleId?: string; target?: Target }) {
  const { sample, file, busy, close, send, raw } = useCase()
  const [sid, setSample] = useState(target ?? sample.id)
  const s = file.samples.find((x) => x.id === sid) ?? sample
  const [op, setOp] = useState<Action['op']>(moduleId ? 'lookup' : 'threads')
  const [id, setId] = useState(moduleId ?? s.modules.find((m) => m.loaded)?.id)
  const [thread, setThread] = useState('current')
  const [kind, setKind] = useState<NonNullable<Action['kind']>>('field')
  const [name, setName] = useState('_IRP')
  const [field, setField] = useState('Tail.Overlay.CurrentStackLocation')
  const [error, setError] = useState('')
  const actions: [Action['op'], string, boolean][] = [
    ['threads', '枚举线程', true],
    ['stack', '读取线程栈', true],
    ['module', '刷新模块记录', true],
    ['fault', '核对异常地址', !!s.fault && !file.replay],
    ['power', '读取电源请求', !!s.power],
    ['powerDetails', '核对电源操作与线程状态', !file.replay && canPowerDetails(s)],
    [
      'faultDetails',
      isInPage(s) ? '核对下层 I/O 状态和访问目标' : '核对访问目标与保存范围',
      !file.replay && canFaultDetails(s)
    ],
    ['exception', '展开保存的异常上下文', [0x7e, 0x1000007e, 0x3b].includes(s.open?.value.code ?? 0)],
    ['lookup', '查询函数、类型或字段', !file.replay],
    ['wait', '检查交接记录（合成）', !!file.replay && !!s.power]
  ]
  async function run() {
    const action: Action = { sample: s.id, op }
    if (op === 'module' || op === 'lookup') action.moduleId = id
    if (op === 'lookup') {
      action.name = name.trim()
      action.kind = kind
      if (kind === 'field') action.field = field.trim()
    }
    if (op === 'stack') action.threadId = thread
    const result = await send({ op: 'tool', action })
    if (result.ref) {
      close()
      raw(result.ref)
    } else if (!result.ok) setError(result.detail ?? '查询未完成')
  }
  return (
    <Surface
      title="只读调试工具"
      onClose={close}
      icon={SquareTerminal}
      sub="仅查询当前样本已核实的对象"
      foot={
        <>
          <Button onClick={close}>返回</Button>
          <Button kind="solid" icon={Play} loading={busy} disabled={!!s.symbolSnapshot || !s.open} onClick={run}>
            执行查询
          </Button>
        </>
      }
    >
      <div className="form-stack">
        {s.symbolSnapshot && <Note tone="attention">{s.symbolSnapshot.reason}</Note>}
        <Field label="目标样本">
          <select
            value={s.id}
            onChange={(e) => {
              const key = e.target.value as Target
              setSample(key)
              setOp('threads')
              setThread('current')
              setId(file.samples.find((s) => s.id === key)?.modules.find((m) => m.loaded)?.id)
            }}
          >
            {file.samples.map((s) => (
              <option key={s.id} value={s.id}>
                {s.id} · {s.file.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="检查动作">
          <select aria-label="检查动作" value={op} onChange={(e) => setOp(e.target.value as Action['op'])}>
            {actions.map(
              ([value, label, available]) =>
                available && (
                  <option key={value} value={value}>
                    {label}
                  </option>
                )
            )}
          </select>
        </Field>
        {(op === 'lookup' || op === 'module') && (
          <Field label="映像">
            <select value={id} onChange={(e) => setId(e.target.value)}>
              {s.modules
                .filter((m) => m.loaded)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id} · {m.name}
                  </option>
                ))}
            </select>
          </Field>
        )}
        {op === 'lookup' && (
          <>
            <Field label="查询类型">
              <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="field">字段偏移与长度</option>
                <option value="type">类型长度</option>
                <option value="symbol">函数或全局名称</option>
                <option value="export">PE 具名导出</option>
              </select>
            </Field>
            <Field label={kind === 'field' || kind === 'type' ? '类型名称' : '名称'}>
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            {kind === 'field' && (
              <Field label="字段路径">
                <input value={field} onChange={(e) => setField(e.target.value)} />
              </Field>
            )}
          </>
        )}
        {op === 'stack' && (
          <Field label="可用线程">
            <select value={thread} onChange={(e) => setThread(e.target.value)}>
              <option value="current">当前线程</option>
              {s.threads?.value.threads.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} · {t.address}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Note>
          {file.replay
            ? '本案只会读取合成快照中的观察。'
            : '本次操作会重新查询转储，生成独立记录。调试器不接受自由命令。'}
        </Note>
        {error && <Note tone="bad">{error}</Note>}
      </div>
    </Surface>
  )
}
