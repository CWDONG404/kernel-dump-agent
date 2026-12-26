import {
  unique,
  type CaseFile,
  type Evidence,
  type Hypothesis,
  type Sample,
  type Target,
  type Turn
} from '../../shared/v2/case'
import type { NativeModule } from '../../shared/v2/native'
import { moduleRecordOps } from '../../shared/v2/module-record'
import { accessModule, canFaultDetails, detailRecorded, mappedModule, moduleKey } from '../../shared/v2/operation'

// 明确选样才缩小调查。普通的“比较访问目标”仍逐份检查；不根据用户输入的地址发起读取。
export function peerQuestion(query: string): { id?: Target } | undefined {
  if (
    !/访问(?:的)?目标.{0,10}(?:找|选|挑|匹配).{0,6}对照|(?:find|choose) (?:a )?peer by access target/i.test(query)
  )
    return
  const anchors = unique(
    [...query.matchAll(/(?:样本\s*|以\s*|从\s*|\bsample\s+)([ABC])(?![A-Za-z0-9_])/gi)].map((m) =>
      m[1]!.toUpperCase()
    )
  )
  return { id: anchors.length === 1 ? (anchors[0] as Target) : undefined }
}

function identityMatches(x: NativeModule, y: NativeModule) {
  return (
    !!x.timestamp &&
    x.timestamp === y.timestamp &&
    x.size === y.size &&
    !!x.name &&
    moduleKey(x.name) === moduleKey(y.name) &&
    (!x.checksum || !y.checksum || x.checksum === y.checksum) &&
    (!x.pdbKey || !y.pdbKey || x.pdbKey === y.pdbKey) &&
    (!x.version || !y.version || x.version === y.version)
  )
}

// 不复用冻结、过期、未验证或重复的原件。工具结果可为 partial（例如目标字节未保存），
// 只有此处单独核过的字段可参与选样。复核映射时必须用各自的基址。
function observe(records: Map<string, Evidence>, s: Sample) {
  const f = s.fault?.value
  const hash = s.actions.hash && records.get(s.actions.hash)
  if (
    !s.open ||
    !s.fault ||
    !f ||
    s.symbolSnapshot ||
    !['ready', 'partial'].includes(s.status) ||
    !hash ||
    hash.target !== s.id ||
    hash.op !== 'hash' ||
    hash.source !== 'file' ||
    hash.coverage !== 'complete' ||
    !/^[0-9a-f]{64}$/i.test(s.file.sha256) ||
    !canFaultDetails(s) ||
    f.accessStatus !== 'verified' ||
    f.contextIP !== 'match' ||
    !f.savedIP ||
    !/^0x[0-9a-f]{1,16}$/i.test(f.savedIP) ||
    BigInt(f.savedIP) !== BigInt(f.ip) ||
    !f.rva ||
    !/^0x[0-9a-f]{1,16}$/i.test(f.rva)
  )
    return
  const verified = (id: string | undefined, ops: readonly string[]) => {
    if (!id) return false
    const e = records.get(id)
    return (
      e?.target === s.id &&
      e.epoch === s.epoch &&
      e.source === 'dbgeng' &&
      ops.includes(e.op) &&
      (e.coverage === 'complete' || e.coverage === 'partial')
    )
  }
  if (!verified(s.open.ref, ['open']) || !verified(s.fault.ref, f.detailed ? ['fault', 'faultDetails'] : ['fault'])) return
  if (f.detailed && !detailRecorded(s, 'fault', records.get(s.fault.ref))) return
  const site = mappedModule(s, f.ip, f.mapping, f.moduleId)
  const target = accessModule(s)
  if (
    !site ||
    !verified(s.moduleRefs[site.id], moduleRecordOps) ||
    BigInt(f.ip) - BigInt(site.base) !== BigInt(f.rva) ||
    (target && !verified(s.moduleRefs[target.id], moduleRecordOps))
  )
    return
  const address = BigInt(f.accessAddress!)
  const nearZero =
    f.detailed &&
    ((address === 0n && f.targetClass === 'zero') ||
      (address > 0n && address < 0x10000n && f.targetClass === 'low'))
  return {
    s,
    f,
    site,
    rva: BigInt(f.rva),
    target,
    address,
    nearZero,
    refs: unique([
      s.open.ref,
      s.fault.ref,
      s.moduleRefs[site.id],
      target && s.moduleRefs[target.id],
      s.actions.hash
    ])
  }
}
type Observation = NonNullable<ReturnType<typeof observe>>

// 此处不将不同机器上的内核指针直接相等当作线索，也不以同一个模块名推导可对齐。
function targetAtSite(a: Observation, b: Observation) {
  if (
    a.f.detailed &&
    a.f.targetClass === 'kernel' &&
    a.target?.timestamp &&
    b.site.timestamp &&
    a.target.name &&
    b.site.name
  )
    return identityMatches(a.target, b.site) && a.address - BigInt(a.target.base) === b.rva
}
function sameSite(a: Observation, b: Observation) {
  return identityMatches(a.site, b.site) && a.rva === b.rva && a.f.access === b.f.access
}

// 模型只获得经核对的位置关系。不发送模块原名、地址、RVA、指纹、构建标识或用户选择的起点。
export function peerProjection(file: CaseFile, left: Sample, right: Sample) {
  if (!left.fault?.value.detailed && !right.fault?.value.detailed) return
  if (![left, right].every((s) => ['A', 'B', 'C'].includes(s.id)) || left.id === right.id) return
  const records = new Map(file.evidence.map((e) => [e.id, e]))
  if (records.size !== file.evidence.length) return
  const a = observe(records, left),
    b = observe(records, right)
  if (!a || !b || left.file.sha256 === right.file.sha256) return
  return {
    leftTargetAtRightIP: targetAtSite(a, b),
    rightTargetAtLeftIP: targetAtSite(b, a),
    sameSiteAndOperation: sameSite(a, b),
    sameLowOffset: a.nearZero && b.nearZero ? a.address === b.address : undefined,
    refs: unique([...a.refs, ...b.refs])
  }
}

/** 公开报告和当前判断共用一套位置解释。绝对地址、偏移和映像名均不进入该投影。 */
export function positionObservation(file: CaseFile, a: Sample, b: Sample) {
  const relation = peerProjection(file, a, b)
  if (!relation) return
  const {
    leftTargetAtRightIP: left,
    rightTargetAtLeftIP: right,
    sameSiteAndOperation,
    sameLowOffset,
    refs
  } = relation
  const limit = '位置线索不能证明调用关系或共同根因。'
  const next = '核对两次访问的操作数来源、对象生命周期和复现条件。'
  if (left && right) return { text: '两份访问目标分别对齐对方的故障指令偏移。', limit, next, refs }
  if (left || right) {
    const from = left ? a.id : b.id,
      to = left ? b.id : a.id
    const checked = (left ? b : a).fault?.value.detailed
    const different = (left ? right : left) === false
    const text = from + ' 的访问目标与 ' + to + ' 的故障指令在相容映像中的偏移相符。'
    return {
      text,
      limit: !checked ? '反向位置待核实。' : different ? '反向偏移或映像标识不符。' : '反向位置未能对齐。',
      next: checked ? next : '补查 ' + to + ' 的访问目标，独立验证反向位置。',
      refs
    }
  }
  if (sameSiteAndOperation && sameLowOffset !== undefined)
    return {
      text: '故障指令位置与访问操作相符，访问的低地址' + (sameLowOffset ? '相同。' : '不同。'),
      limit,
      next,
      refs,
      conflict: !sameLowOffset
    }
}

interface Result {
  lines: string[]
  refs: string[]
  next?: Target
  purpose?: string
  hypothesis?: Hypothesis
  gap?: Turn['positionGap']
}
export function findPeer(file: CaseFile, samples: Sample[], id: Target | undefined): Result {
  const records = new Map(file.evidence.map((e) => [e.id, e]))
  const anchor = samples.find((s) => s.id === id)
  const unavailable = (message: string, refs: string[] = []): Result => ({ lines: [message], refs })
  if (records.size !== file.evidence.length) return unavailable('存在重复的证据编号，暂停定向对照。')
  if (!id || !anchor || samples.length < 2)
    return unavailable(
      '请在当前提问范围内指定一个起点和至少一份对照。例如，选中 A / C 后提问“以样本 A 为起点，按访问目标找对照”。'
    )
  const a = observe(records, anchor)
  if (!a)
    return unavailable(
      id + ' 的文件指纹、0x7E 访问记录、保存的 RIP 或唯一指令映射尚未全部核实。先核对原件和当前符号代的记录。',
      unique([anchor.open?.ref, anchor.fault?.ref])
    )
  const seen = new Set([anchor.file.sha256])
  const omitted: Target[] = []
  const peers = samples
    .filter((s) => s !== anchor)
    .flatMap((s) => {
      const obs = observe(records, s)
      if (!obs || seen.has(s.file.sha256)) {
        omitted.push(s.id)
        return []
      }
      seen.add(s.file.sha256)
      return [obs]
    })
  if (!peers.length)
    return unavailable('范围内没有可独立核验的对照。请检查重复文件、原件指纹、异常上下文与映像表。', a.refs)
  const refs = unique([...a.refs, ...peers.flatMap((p) => p.refs)])
  const lines = omitted.length ? [omitted.join(' / ') + ' 缺少独立且可核验的现场，未作为对照。'] : []
  if (!a.f.detailed)
    return {
      lines: [...lines, id + ' 的访问目标尚未完成追加核验，无法选定对照。'],
      refs,
      next: id,
      purpose: '先核验 ' + id + ' 的访问目标，决定是否有值得补查的对照'
    }
  const low = a.nearZero
  const candidates = peers.filter((b) => (low ? sameSite(a, b) : targetAtSite(a, b)))
  const rule = low ? '按相同操作、相容映像和相同故障偏移' : '按目标映像与对照指令的相对位置'
  if (!low && !a.target)
    return {
      gap: {anchor:id,ref:anchor.fault!.ref,reason:'noMapping'},
      lines: [
        ...lines,
        id +
          ' 的访问目标没有唯一落在可对齐的已加载映像内，也没有可比的低地址偏移。缺少能区分对照的线索，停止定向补查。'
      ],
      refs
    }
  if (candidates.length !== 1) {
    lines.push(
      candidates.length
        ? rule + ' 找到多个对照（' + candidates.map((p) => p.s.id).join(' / ') + '），请缩小提问范围后重试。'
        : rule + ' 未找到可核实的对照。建议分别检查对象来源，不能据此排除共同上游。'
    )
    return { lines, refs, gap:{anchor:id,ref:anchor.fault!.ref,reason:candidates.length?'ambiguous':'noMatch'} }
  }
  const b = candidates[0]!,
    peer = b.s.id
  const describe = (offset: bigint) => '0x' + offset.toString(16).toUpperCase()
  const reason = low
    ? id + ' 访问低地址 ' + describe(a.address) + '，' + peer + ' 在相容映像的同一指令偏移发生了相同类型的访问。'
    : id + ' 的访问目标和 ' + peer + ' 的故障指令分别位于标识相容的映像内，偏移均为 ' + describe(b.rva) + '。'
  const prediction = low ? '对照也应访问相同的低地址。' : '对照的访问目标也应落在起点故障指令的映像偏移处。'
  lines.push('对照选 ' + peer + '。' + reason)
  const title = low
    ? id + ' 与 ' + peer + ' 的同一故障位置都访问了相同低地址'
    : id + ' 与 ' + peer + ' 的访问目标分别对齐了对方的故障位置'
  const match = low ? !!b.nearZero && a.address === b.address : targetAtSite(b, a)
  // “对照的目标位置无法映射”不能作为位置不一致的反证。已核实的低地址是例外。
  const tested = b.f.detailed && !!b.f.targetClass && (low || match !== undefined || !!b.nearZero)
  const verdict: Hypothesis['verdict'] = !b.f.detailed
    ? 'open'
    : !tested
      ? 'blocked'
      : match
        ? 'supported'
        : 'challenged'
  const next = '核对两份现场中操作数的来源、对象生命周期与复现条件。位置相符不能证明调用关系或共同根因。'
  const proof = unique([...a.refs, ...b.refs])
  const hypothesis: Hypothesis = {
    id: 'X' + id + peer,
    position: {
      anchor: id,
      peer,
      kind: low ? 'low' : 'image',
      rva: describe(b.rva),
      predicted: describe(low ? a.address : a.rva),
      faultRefs: [anchor.fault!.ref, b.s.fault!.ref]
    },
    title,
    prediction,
    verdict,
    next,
    support: verdict === 'supported' ? proof : [],
    against: verdict === 'challenged' ? proof : []
  }
  const purpose = '按 ' + id + ' 的访问目标选择 ' + peer + '。' + prediction
  if (!b.f.detailed)
    return { lines: [...lines, prediction + ' 尚未取得该项追加核验。'], refs, next: peer, purpose, hypothesis }
  lines.push(
    tested
      ? match
        ? low
          ? '两份记录访问的低地址相同。'
          : peer + ' 的访问目标也对齐了 ' + id + ' 的故障指令，偏移为 ' + describe(a.rva) + '。'
        : '对照的访问目标与上述预测不符，这个位置假设受到反驳。'
      : '对照的目标映射不足，当前无法验证反向位置。',
    next
  )
  return { lines, refs, hypothesis }
}
