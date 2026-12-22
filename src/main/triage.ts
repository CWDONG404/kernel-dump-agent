import type { Evidence, ReportV1 } from '../shared/contracts'

type Finding = {
  summary: string
  detail: string
  next: string
  evidenceIds: string[]
}

export function commandFailed(text: string) {
  return /\[Kernel Dump Agent: command failed|is not extension gallery command|no export\s+\S+\s+found|extension .*? not found|could not load (?:the )?extension|The call to LoadLibrary\([^\r\n]*\) failed/i.test(text)
}

export function hex(text?: string) {
  const digits = text?.trim().toLowerCase().replace(/^0x/, '').replaceAll('`', '')
  return digits && /^[0-9a-f]{1,16}$/.test(digits) ? digits.replace(/^0+(?=.)/, '') : undefined
}

// 只关联完整的 IRP 地址。无地址、命令失败或部分数字相同都不足以建立引用。
function findIrp(value: string | undefined, evidence: Evidence[]) {
  const target = hex(value)
  if (!target || target.length < 12) return []
  return evidence.filter(item => {
    if (!/^!(?:poaction|irpfind)$/i.test(item.command ?? '') || commandFailed(item.content)) return false
    for (const entry of item.content.matchAll(/\b(?:0x)?[0-9a-f]{8}`?[0-9a-f]{8}\b/gi)) {
      if (hex(entry[0]) === target) return true
    }
    return false
  }).map(item => item.id)
}

// lm 的区间右端不包含在模块内。重叠、截断或缺少完整地址时宁可不报模块。
export function instructionIndex(code: string) {
  return ({ '0xa': 3, '0xd1': 3, '0x3b': 1, '0x7e': 1, '0x1000007e': 1, '0x1e': 1, '0x50': 2 } as Record<string, number>)[code]
}

export function instructionModule(check: ReportV1['bugcheck'], evidence: Evidence[]) {
  const position = instructionIndex(check.code)
  if (position === undefined) return
  return moduleAtAddress(check.parameters[position], evidence)
}

// 返回地址和故障指令使用同一套加载区间规则，但不是同一种证据。
export function moduleAtAddress(value: string | undefined, evidence: Evidence[]) {
  const ip = hex(value)
  const rawIp = value?.trim()
  if (!ip || ip === '0' || !rawIp || !/^(?:0x)?[\da-f]{8}`?[\da-f]{8}$/i.test(rawIp)) return
  const address = BigInt('0x' + ip)
  const matches: { name: string; id: string; offset: string; image?: string }[] = []
  const pattern = /^\s*((?:0x)?[\da-f]{8}`?[\da-f]{8})[ \t]+((?:0x)?[\da-f]{8}`?[\da-f]{8})[ \t]+([\w.-]+)(?:[ \t]+([\w.-]+\.(?:sys|exe|dll))\b)?/gim
  for (const item of evidence) {
    if (item.category !== 'modules' || commandFailed(item.content) || /(?:truncated|已截断)/i.test(item.content)) continue
    if (item.command === 'FaultContext') continue
    const loaded = item.content.split(/^\s*Unloaded modules\s*:/im, 1)[0]!
    for (const line of loaded.matchAll(pattern)) {
      const start = BigInt('0x' + hex(line[1]))
      const end = BigInt('0x' + hex(line[2]))
      if (start <= address && address < end) matches.push({
        name: line[3]!, id: item.id, offset: '0x' + (address - start).toString(16),
        ...(line[4] ? { image: line[4] } : {})
      })
      if (matches.length > 1) return
    }
  }
  return matches[0]
}

export function triage(check: ReportV1['bugcheck'], evidence: Evidence[]): Finding | undefined {
  const subtype = hex(check.parameters[0])
  const source = evidence.find(item => item.category === 'bugcheck' && !commandFailed(item.content) &&
    /Bugcheck\s+(?:code\s*[:=]?\s*)?(?:0x)?[0-9a-f]+/i.test(item.content))
  const fallback = evidence.find(item => item.category === 'diagnostic' &&
    !commandFailed(item.content) && /BugCheck\s+(?:0x)?[0-9a-f]+\s*,\s*\{/i.test(item.content))
  const origin = source ?? fallback
  const evidenceIds = origin ? [origin.id] : []
  if (check.code === '0xc2') {
    if (subtype === '99') return {
      summary: '释放内核内存时，Windows 检测到地址无效。',
      detail: '子类型 0x99 表示释放地址无效，也可能是内存块的管理信息已损坏。第二个参数是待释放地址。',
      next: '对照分配时的原始指针和释放时传入的地址，再核对内存块的管理信息。', evidenceIds
    }
    if (subtype === '6' || subtype === '7') return {
      summary: '系统检测到同一块内核内存被重复释放。',
      detail: '子类型 0x0' + subtype + ' 表示尝试释放已经释放过的内存块。',
      next: '查找第一次释放的位置，核对清理和异常退出路径是否重复回收同一对象。', evidenceIds
    }
    return {
      summary: 'Windows 检测到不合法的内核内存池操作。',
      detail: '内存池请求未通过系统检查。仅凭这个停止码还不能区分分配、释放或更早的破坏。',
      next: '对照第一个参数和调用栈，确认系统拒绝的是哪一种内存操作。', evidenceIds
    }
  }
  if (check.code === '0x9f' && subtype === '3') {
    const irps = findIrp(check.parameters[3], evidence)
    return {
      summary: '设备未在规定时间内完成电源请求。',
      detail: '参数 1 为 3，参数 4 指向被阻塞的 IRP。' +
        (irps.length ? '在电源或 IRP 列表中找到了同一地址。' : '目前还不能确认哪一层驱动持有请求。'),
      next: '用参数 2 对照物理设备，检查参数 4 对应请求在设备栈各层的完成状态。',
      evidenceIds: [...evidenceIds, ...irps]
    }
  }
  if (check.code === '0x9f' && subtype === '4') return {
    summary: '电源状态转换等待即插即用子系统同步时超时。',
    detail: '参数 3 标出当时持有 PnP 锁的线程，参数 4 指向诊断结构。',
    next: '核对持锁线程的调用栈与同一时间的设备插拔记录。', evidenceIds
  }
  if (check.code === '0x133' && subtype === '0') return {
    summary: '一次 DPC 或中断服务例程超出了执行时限。',
    detail: '参数 2 是本次执行占用的时钟节拍，参数 3 是允许的节拍数。',
    next: '对照出错处理器的栈帧，确认超时前正在执行的回调。', evidenceIds
  }
  if (check.code === '0x133' && subtype === '1') return {
    summary: '系统处理高优先级任务的累计时间超过限制。',
    detail: '参数 2 给出观察周期。最后一帧只能说明触发看门狗时的执行位置。',
    next: '结合多次转储或性能跟踪，核对各模块的 DPC 与中断耗时分布。', evidenceIds
  }
  const advice: Record<string, [string, string, string]> = {
    '0xa': ['在较高 IRQL 下发生了无效的内存访问。', '参数 1 是访问目标，参数 4 是发起访问的指令。', '先核对参数 4 所属模块，再对照参数 2 的 IRQL 与参数 3 的操作类型。'],
    '0xd1': ['驱动在不合适的 IRQL 下访问了内存。', '参数 1 是被访问的地址，参数 4 是访问它的指令地址。', '对照模块范围和故障栈，确认参数 4 所在函数及其调用方。'],
    '0x3b': ['系统服务例程发生异常。', '参数 1 为异常代码，参数 2 为异常指令，参数 3 指向异常上下文。', '对照异常上下文和故障指令，先确认发生了哪种异常。'],
    '0x7e': ['系统线程遇到未处理的异常。', '参数 2 为异常地址，参数 3 和参数 4 分别指向异常记录与上下文。', '结合参数 1 的异常代码，核对故障指令与异常记录是否一致。'],
    '0x50': ['内核访问了无效的系统内存。', '参数 1 为访问目标，参数 3 在可用时标出指令地址。参数 4 为缺页类型。', '结合系统版本核对访问类型和缺页类型，检查指令与目标地址的关系。'],
    '0x124': ['WHEA 报告了严重错误。', '参数 1 标明来源类型，参数 2 指向错误记录。仅靠停止码无法确认故障部件。', '对照 WHEA 错误记录与同一时间的系统事件，确认错误来源。']
  }
  const guidance = advice[check.code]
  if (guidance && origin) {
    const owner = instructionModule(check, evidence)
    return {
      summary: guidance[0],
      detail: guidance[1] + (owner ? '故障指令落在 ' + owner.name + ' 的加载范围内，仍需核对上下文。' : ''),
      next: guidance[2], evidenceIds: owner ? [...evidenceIds, owner.id] : evidenceIds
    }
  }
  return undefined
}
