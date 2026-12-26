import { unique, type CaseFile, type Evidence, type Sample, type Turn } from '../../shared/v2/case'
import { currentObservations, observationView } from '../../shared/v2/module-record'
import { framePosition } from '../../shared/v2/stack'
import type { NativeFrame } from '../../shared/v2/native'

const limit = 8
const stackLimit = 6
type Stack = Sample['stacks'][number]
type FrameQuery = {
  ref: string
  direct: boolean
  sample?: string
  thread?: 'current' | 'exception'
  numbers: number[]
  from: boolean
  issue?: string
}

function numberOf(token: string) {
  if (/^0x|[a-f]/i.test(token)) return Number.parseInt(token, 16)
  if (/^\d+$/.test(token)) return Number(token)
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s.replace('两', '二'))
  const match = /^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(token)
  if (match) return (match[1] ? digit(match[1]) : 1) * 10 + (match[2] ? digit(match[2]) : 0)
  return token.length === 1 ? digit(token) : -1
}

/** 只解析用户已经给出的编号和帧号，绝不把输入当调试器参数或地址。 */
export function frameQuestion(goal: string): FrameQuery | undefined {
  const text = goal.normalize('NFKC')
  if (!/栈|帧|stack|frame|#\s*\d/i.test(text)) return
  const ids = new Set<string>()
  const rest = text.replace(/(?<![\w./\\-])E\d{3,}(?![\w]|[.](?:sys|dll|exe|pdb|dmp)\b)/gi, (id) => {
    ids.add(id.toUpperCase())
    return ' '
  })
  if (!ids.size) return
  const sample =
    /(?:样本\s*|sample\s+)([ABC])(?!\w)/i.exec(text)?.[1] ??
    /(?:^|[\s(])([ABC])\s*(?:[:·-]\s*)?E\d{3,}/i.exec(text)?.[1]
  const thread = /异常(?:现场|上下文|栈)|exception stack/i.test(rest)
    ? 'exception'
    : /当前(?:线程|栈)|current (?:thread|stack)/i.test(rest)
      ? 'current'
      : undefined
  const direct =
    !/(?:再|继续|顺便|同时|并).{0,10}(?:查|看|找|枚举).{0,8}线程|继续调查|继续深挖|追加调查|反例|反证|推翻|受害者|根因|[.](?:sys|dll|exe)\b/i.test(
      rest
    )
  const token = '(?:0x[0-9a-f]+|[0-9][0-9a-f]*|[零一二两三四五六七八九十]+)'
  const prefix = '(?:第\\s*#?|#|帧(?:号|偏移)?\\s*[:=#]?|(?:frames?|offset|偏移)\\s*[:=#]?)'
  const sep = '(?:\\s*帧)?\\s*(?:/|和|与|、|,|及|到|至|~|-|and|vs\\.?)\\s*(?:第\\s*#?|#)?\\s*'
  // 多取一个位置仅用于识别超限，不能默默截断用户明确指定的列表。
  const run = token + '(?:' + sep + token + '){0,' + limit + '}'
  const pattern = new RegExp(prefix + '\\s*(' + run + ')|(?<![\\w.+-])(' + run + ')\\s*帧', 'gi')
  const groups = [...rest.matchAll(pattern)].map((m) => m[1] ?? m[2]!)
  const numbers = groups.flatMap((group) => (group.match(new RegExp(token, 'gi')) ?? []).map(numberOf))
  const range = groups.some((part) => /至|到|~|-/.test(part))
  const start = numbers[0]!,
    end = numbers[1]!
  const from =
    numbers.length === 1 && /从|起始|开始|往后|向后|之后|(?:偏移|offset)\s*[:=#]?\s*\d|\b(?:from|start)\b/i.test(rest)
  let issue: string | undefined
  if (ids.size !== 1) issue = '请一次指定一条栈记录，分别核对各自的帧。'
  else if (
    numbers.some((n) => !Number.isSafeInteger(n) || n < 0 || n > 65535) ||
    new Set(numbers).size !== numbers.length ||
    numbers.length > limit ||
    (range && (numbers.length !== 2 || end <= start || end - start >= limit))
  )
    issue = '请给出不重复的帧号。连续区间按升序每次最多核对 8 帧。'
  else if (/\d[.]\d|[第#]\s*-\s*\d/.test(rest) || (!numbers.length && /第|#|偏移|offset/i.test(rest)))
    issue = '未能识别帧号，请使用“第 2/3 帧”或“从第 0x0a 帧开始”。'
  else if (range) numbers.splice(0, 2, ...Array.from({ length: end - start + 1 }, (_, i) => start + i))
  return { ref: [...ids][0]!, numbers, from, sample: sample?.toUpperCase(), thread, direct, issue }
}

function activeStack(s: Sample, st: Stack, records: Map<string, Evidence>) {
  const e = records.get(st.ref)
  return (
    !!e &&
    (e.op === 'stack' || e.op === 'exception') &&
    (e.op !== 'exception' || st.value.threadId === 'exception') &&
    st.value.frames.length > 0 &&
    !s.symbolSnapshot &&
    s.status !== 'failed' &&
    s.status !== 'cancelled' &&
    s.status !== 'opening'
  )
}

function moduleFor(s: Sample, f: NativeFrame) {
  const id = framePosition(s, f).moduleId
  return id ? s.modules.find((m) => m.loaded && m.id === id) : undefined
}

function segment(s: Sample, stack: Stack, q?: FrameQuery) {
  const all = stack.value.frames
  const first = q?.numbers[0]
  const chosen =
    first === undefined
      ? (q ? all.toSorted((a, b) => a.index - b.index) : all).slice(0, limit)
      : q!.from
        ? all
            .filter((f) => f.index >= first)
            .sort((a, b) => a.index - b.index)
            .slice(0, limit)
        : q!.numbers.flatMap((i) => all.filter((f) => f.index === i))
  const indices = chosen.map((f) => f.index)
  const missing = q?.numbers.filter((i) => !indices.includes(i)) ?? []
  const start = indices.length ? Math.min(...indices) : (first ?? 0)
  const end = indices.length ? Math.max(...indices) : start
  const before = all.filter((f) => f.index < start).length
  const after = all.filter((f) => f.index > end).length
  const modules = chosen.map((f) => moduleFor(s, f))
  const sameImage =
    chosen.length === 2 && !missing.length && modules[0] && modules[1] ? modules[0].id === modules[1].id : undefined
  const window = q
    ? {
        indices,
        before,
        after,
        between: all.length - before - after - chosen.length,
        missing,
        sourceTruncated: stack.value.truncated,
        sameImage
      }
    : undefined
  return { stack, chosen, modules, window, truncated: stack.value.truncated || chosen.length < all.length }
}

/** 非普通帧号序列无法用默认 paths 数组准确表达其下标。原文授权后才有显式 indices。 */
function validIndices(st: Stack) {
  const frames = st.value.frames
  return (
    frames.every((f) => Number.isSafeInteger(f.index) && f.index >= 0 && f.index <= 65535) &&
    new Set(frames.map((f) => f.index)).size === frames.length
  )
}
export function requestedStack(s: Sample, q: FrameQuery, records: Map<string, Evidence>) {
  if (q.issue || (q.sample && q.sample !== s.id)) return
  const matching = s.stacks.filter((st) => st.ref === q.ref)
  const st = matching[0]
  if (matching.length !== 1 || !st || !activeStack(s, st, records) || !validIndices(st)) return
  if (q.thread && q.thread !== st.value.threadId) return
  return st
}

/** 传入的样本已经做过 observationView。仅在本轮问题原文获准时才能传入 q。 */
export function stackWindows(file: CaseFile, s: Sample, q?: FrameQuery, additional: string[] = []) {
  const records = currentObservations(file, s)
  const requested = q && requestedStack(s, q, records)
  const counts = new Map<string, number>()
  for (const st of s.stacks) counts.set(st.ref, (counts.get(st.ref) ?? 0) + 1)
  const valid = s.stacks.filter(
    (st) =>
      counts.get(st.ref) === 1 &&
      activeStack(s, st, records) &&
      (st === requested || st.value.frames.every((f, i) => f.index === i))
  )
  const anchors = valid.filter((st) => ['current', 'exception'].includes(st.value.threadId))
  const keep = new Set([...(requested ? [requested] : []), ...anchors])
  if (!q?.direct) {
    for (const st of valid) if (additional.includes(st.ref)) keep.add(st)
    for (const st of valid.toReversed()) keep.add(st)
  }
  const shown = new Set([...keep].slice(0, stackLimit))
  return valid.filter((st) => shown.has(st)).map((st) => segment(s, st, st === requested ? q : undefined))
}

function numberLabel(i: number) {
  return '#' + i + '（0x' + i.toString(16).padStart(2, '0') + '）'
}
function possibleConflict(note: string | undefined, same: boolean) {
  if (!note) return false
  return note.split(/[。！!；;\n]/).some((sentence) => {
    if (
      /[?？]|是否|也许|可能|疑似|待核|未知|尚未|无法|不能|未能|不确定|不代表|假设|如果|并非|不一定|不等于/.test(
        sentence
      )
    )
      return false
    return same
      ? /不同(?:的)?(?:加载)?(?:模块|映像)|不(?:是|在|属于)同一(?:个)?(?:模块|映像)/.test(sentence)
      : !/不是|不在|不属于/.test(sentence) && /同一(?:个)?(?:加载)?(?:模块|映像)|同模块/.test(sentence)
  })
}

/** 与模型意见分开核对。按当前记录的原始帧号、唯一映像范围及证据代判断。 */
export function frameAnswer(file: CaseFile, samples: Sample[], q: FrameQuery, turn: Turn) {
  const text: string[] = [],
    refs: string[] = []
  const finish = () => {
    if (turn.method === 'model' && turn.calls && file.grant?.fields.question === false)
      text.push('本机已按问题核对。未授权本轮原文，模型没有收到指定记录或帧号的选择信息。')
    return { answer: text.join('\n'), refs: unique(refs) }
  }
  if (q.issue) {
    text.push(q.issue)
    return finish()
  }
  const matches = samples.flatMap((s) => {
    const records = currentObservations(file, s)
    const stack = requestedStack(s, q, records)
    return stack ? [{ s: observationView(file, s, records), stack, records }] : []
  })
  if (matches.length !== 1) {
    text.push('当前样本范围和符号代内找不到与问题相符的唯一栈记录。请核对证据编号、线程上下文和采集状态。')
    return finish()
  }
  const { s, stack, records } = matches[0]!
  const picked = segment(s, stack, q),
    window = picked.window!
  refs.push(stack.ref)
  text.push(s.id + ' · ' + stack.ref + ' · 本机按原始帧号核对，从 0 起算，纯数字按十进制。')
  for (const [i, f] of picked.chosen.entries()) {
    const module = picked.modules[i]
    if (module) refs.push(s.moduleRefs[module.id]!)
    const position = framePosition(s, f)
    if (position.recomputed && f.moduleId && s.moduleRefs[f.moduleId]) refs.push(s.moduleRefs[f.moduleId]!)
    text.push(
      numberLabel(f.index) +
        ' · ' +
        (module
          ? module.name
          : position.recomputed
            ? '相对地址与映像范围冲突，不能确定归属'
            : '没有可核实的唯一映像映射')
    )
  }
  if (window.missing.length) text.push(window.missing.map(numberLabel).join('、') + ' 不在已取得的帧中。')
  if (window.sameImage !== undefined) {
    text.push(
      (window.sameImage ? '两帧属于同一加载映像。' : '两帧属于不同加载映像。') +
        '帧位置本身不能证明直接调用关系或故障责任。'
    )
    if (turn.method === 'model' && file.grant?.fields.question && possibleConflict(turn.modelNote, window.sameImage))
      text.push('模型意见可能与本机帧映射冲突。请按原栈和模块范围核对。')
  } else if (q.numbers.length === 2) text.push('证据不足，无法判断两帧是否属于同一模块。')
  if (window.before || window.after || window.between)
    text.push('本次未列出前 ' + window.before + ' 帧、其间 ' + window.between + ' 帧、后 ' + window.after + ' 帧。')
  if (window.sourceTruncated || records.get(stack.ref)?.coverage !== 'complete')
    text.push('原栈已截断或仅部分可读，无法补出缺失帧。')
  if (!stack.value.contextRestored) text.push('调试上下文未确认恢复，请先复核本条记录。')
  return finish()
}
