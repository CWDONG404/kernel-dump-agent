import type { DiagnosticBrief, Evidence, ReportV1 } from '../shared/contracts'
import { commandFailed, hex, instructionIndex, instructionModule, triage } from './triage'

import { addressKey, badStack, kernel, key, lmRow, poolAddressMismatch, poolCaller, trapLink, unloadedCount } from './call-path'
export { trapLink } from './call-path'

type Check = ReportV1['bugcheck']
type Reasons = DiagnosticBrief['reasons']
const exceptionCodes: Record<string, string> = {
  c0000096: '特权指令异常', c0000005: '内存访问冲突', c000001d: '非法指令异常',
  c0000094: '整数除零异常', c00000fd: '栈溢出', '80000003': '断点异常',
  '80000002': '数据未对齐异常', c0000006: '页内读取错误', c0000409: '快速失败异常'
}

export function exceptionStatus(check: Check) {
  if (!['0x7e', '0x1000007e', '0x3b', '0x1e'].includes(check.code)) return
  const code = hex(check.parameters[0])
  if (!code || !/^(?:[\da-f]{1,8}|ffffffff[89a-f][\da-f]{7})$/.test(code)) return
  return code.slice(-8).padStart(8, '0')
}

function causeFor(check: Check, fallback?: string) {
  const exception = exceptionStatus(check)
  if (exception) {
    const place = check.code === '0x3b' ? '系统服务' : check.code === '0x1e' ? '内核' : '系统线程'
    return place + '未能处理' + (exceptionCodes[exception] ?? '异常') + '（0x' + exception.toUpperCase() + '）。'
  }
  const other: Record<string, string> = {
    '0x1a': '内存管理器发现严重错误。', '0xef': 'Windows 的关键进程或线程意外终止。',
    '0x7a': 'Windows 无法把所需的内核数据页读入内存。', '0xf4': '系统运行所需的关键对象意外终止。',
    '0x139': '内核发现关键数据结构损坏。', '0x101': '一个处理器未在规定时间内响应时钟中断。',
    '0x154': '内核存储组件遇到意外异常。', '0x9f': '设备电源状态切换发生错误。',
    '0x133': '中断或延迟过程调用占用处理器时间过长。', '0x1': '线程进入和退出系统调用时的 APC 状态不一致。'
  }
  return fallback ?? other[check.code] ?? (check.code === 'unknown' ? '未读到有效的蓝屏停止码。' :
    '已读到停止码 ' + check.code + '，尚不能确定触发机制。')
}

function loadedImages(items: Evidence[]) {
  const result: { name: string; image: string; id: string; build?: string; numeric:boolean }[] = []
  for (const item of items) {
    if (item.category !== 'modules' || commandFailed(item.content) || /truncated|已截断/i.test(item.content)) continue
    const loaded = item.content.split(/^\s*Unloaded modules\s*:/im, 1)[0]!
    for (const line of loaded.split(/\r?\n/)) {
      const match = line.match(lmRow)
      if (!match) continue
      const build = line.slice(match[0].length).match(/^\s+([a-f\d]{8})\s+\(This is a reproducible build file hash, not a timestamp\)/i)?.[1]
      result.push({ name: match[3]!, image: match[4] ?? match[3]!, id: item.id, build: build?.toUpperCase(), numeric: !match[1]!.startsWith('[') && !match[2]!.startsWith('[') })
    }
  }
  return result
}

// 只读取分析引擎生成的固定记录。此处的指令归属与源代码责任分开判断。
export function readContext(items: Evidence[]) {
  const item = items.find(e => e.command === 'FaultContext' && !commandFailed(e.content))
  if (!item) return
  const field = (name: string) => new RegExp('^' + name + '=(match|mismatch|missing)$', 'm').exec(item.content)?.[1]
  const image = /^Image=([\w.-]{1,128})\+(0x[\da-f]{1,8})$/im.exec(item.content)
  const ip = addressKey(/^FaultIP=([^\r\n]+)$/m.exec(item.content)?.[1])
  if (!ip) return
  const version = /^FileVersion=(\d{1,5}(?:\.\d{1,5}){3})$/m.exec(item.content)?.[1]
  const instruction = /^Mnemonic=([a-z][a-z0-9]{1,17})$/im.exec(item.content)?.[1]
  const operand = instruction?.toLowerCase() === 'mov' ? /^OperandClass=(system_register|segment_register|memory)$/m.exec(item.content)?.[1] : undefined
  const access = /^Access=(read|write|execute)$/m.exec(item.content)?.[1]
  const ambiguous = /^Mapping=ambiguous$/m.test(item.content)
  const unmapped = /^Mapping=missing$/m.test(item.content)
  return { id: item.id, ip, version, instruction, operand, access, ambiguous, unmapped, image: image?.[1], offset: image?.[2],
    exception: field('ExceptionRecord'), rip: field('ContextIP') }
}

// 只接受符号已匹配且指向同一条 IRP 的结构化设备记录。设备层不是责任结论。
export function readPower(check:Check, items:Evidence[]) {
  if (check.code!=='0x9f' || hex(check.parameters[0])!=='3') return
  const target=addressKey(check.parameters[3])
  const symbol=items.filter(e=>e.command==='KernelSymbols' && e.category==='symbols').at(-1)
  if (!target || symbol?.content.trim()!=='Kernel symbols loaded') return
  const rows=items.filter(e=>e.command==='PowerRequest' && e.category==='diagnostic' && !commandFailed(e.content))
  if (rows.length!==1) return
  const item=rows[0]!
  if (addressKey(/^Request=([^\r\n]+)$/m.exec(item.content)?.[1])!==target) return
  const file=/^PowerDeviceImage=([\w.-]{1,120}\.sys)$/im.exec(item.content)?.[1]
  const minor=/^PowerMinor=([0-3])$/m.exec(item.content)?.[1]
  if (!file || !minor) return
  const images=loadedImages(items).filter(row=>key(row.image)===key(file))
  if (images.length!==1) return
  const operation = ['等待唤醒','电源序列','设置电源状态','查询电源状态'][Number(minor)]!
  return {id:item.id, imageId:images[0]!.id, symbolId:symbol.id, file, minor:Number(minor), operation}
}

export function diagnose(check: Check, items: Evidence[], architecture = ''): DiagnosticBrief {
  const finding = triage(check, items)
  const cause = causeFor(check, finding?.summary)
  const reasons: Reasons = []
  const add = (text: string, ...ids: (string | undefined)[]) =>
    reasons.push({text, evidenceIds: [...new Set(ids.filter((id): id is string => !!id))].sort()})
  const stop = items.find(e => e.category === 'bugcheck' && !commandFailed(e.content))?.id ?? finding?.evidenceIds[0]
  const ip = instructionIndex(check.code)
  const table = instructionModule(check, items)
  const record = ip === undefined ? undefined : readContext(items)
  const context = record && ip !== undefined && record.ip === addressKey(check.parameters[ip]) ? record : undefined
  const native = context?.image && context.offset
    ? { name: context.image, image: context.image, offset: context.offset, id: context.id } : undefined
  const owner = table ?? native
  const trap = trapLink(check, items)
  const images = loadedImages(items)
  const same = images.filter(e => key(e.name) === key(trap?.module ?? ''))
  const automatic = items.find(e => e.category === 'diagnostic' && !commandFailed(e.content) &&
    /Probably caused by\s*:\s*[\w.-]+\.sys\b/i.test(e.content))
  const auto = automatic?.content.match(/Probably caused by\s*:\s*([\w.-]+\.sys)\b/i)?.[1]
  const validAuto = auto && !kernel.test(key(auto)) ? auto : undefined
  const disagree = !!((table && context?.unmapped) ||
    (native && !table && images.some(row=>row.numeric)) ||
    (table && native && (key(table.image ?? table.name) !== key(native.name) || hex(table.offset) !== hex(native.offset))))
  const mismatch = (record && !context) || context?.ambiguous || context?.exception === 'mismatch' || context?.rip === 'mismatch'
  const where = owner?.image ?? owner?.name
  const otherCandidate = !!(!where && trap && validAuto && key(validAuto)!==key(trap.module))
  const conflict = otherCandidate || !!(where && ((validAuto && key(validAuto) !== key(where)) ||
    (trap && (key(trap.module) !== key(owner!.name) || (trap.offset && hex(trap.offset) !== hex(owner!.offset))))))
  const complete = context?.rip === 'match' && (context.exception === 'match' || check.code === '0x3b')
  const abbreviated = items.some(i=>i.category === 'stack' && badStack.test(i.content))
  const matchedSymbols = items.filter(i=>i.category==='symbols' && i.command==='KernelSymbols').at(-1)?.content.trim() === 'Kernel symbols loaded'
  if (check.code === '0xc2') {
    const subtype = hex(check.parameters[0])
    const invalid = subtype === '99'
    const release = poolCaller(check, items)
    const unaligned = poolAddressMismatch(check, architecture)
    const origin = items.find(e=>e.category==='stack')?.id
    if (release) {
      add('Windows 在释放内存时停止。ExFreePool 的返回地址落在 ' + release.name + '+' + release.offset +
        (release.count > 1 ? '，连续 ' + release.count + ' 帧的地址都与这个驱动相符。' : '，与紧邻的调用帧相符。'),
        release.stackId, release.moduleId, release.symbolId)
      if (release.audio) add('再往上是 Windows 音频框架 PortCls，排查范围可以缩小到音频驱动路径。', release.stackId, release.moduleId)
    }
    if (invalid) {
      add(unaligned ? '子类型 0x99 表示释放地址无效。这个地址不符合 x64 常规内存池分配起点的 16 字节对齐要求。' :
        '子类型 0x99 指向无效的释放地址。该参数记录的是要释放的内存，不能当作出错指令。',stop)
    } else if (finding) add(finding.detail,stop)
    const limit = invalid ? '先查释放指针是否发生偏移或被改写，再查内存块的管理信息是否更早损坏。仅凭 0x99 不能判定重复释放。' :
      '当前调用栈显示了这次释放，第一次释放的位置仍需从对象生命周期核对。'
    if (release && validAuto && key(validAuto)!==key(release.name)) {
      add('调试器另列出 ' + validAuto + '，与释放调用方不同。',automatic?.id)
      return { cause,subject:'暂时无法定位',basis:'conflict',confidence:'low',reasons,limit:'释放调用方与调试器提名不同，不能直接指定责任驱动。',
        next:'保留原始转储与复现步骤，交给维护者比对分配、写入和释放路径。' }
    }
    if (release) {
      const where = release.audio ? '音频驱动' : '驱动'
      return { cause:invalid ? where + '释放内核内存时，Windows 检测到地址无效。' : cause,
        subject: release.name, offset: release.offset, confidence:'medium', basis:'pool',
        phase: release.audio?'audio_free':'pool_free', reasons, limit,
        next: (release.audio ? '保持音频设备、输入输出选择和操作顺序不变' : '固定设备和复现步骤') +
          '，在测试机上对比两个已获准的驱动版本，分别记录蓝屏次数和触发步骤。',
        followUp: '从 ' + release.name + '+' + release.offset + ' 对应的释放调用往前追，' +
          (invalid ? '核对传入指针是否仍等于分配起点。若相同，再查内存块的管理信息。' :
          '检查正常退出和失败回滚是否释放了同一个对象。') }
    }
    if (invalid || subtype === '6' || subtype === '7') {
      add(abbreviated ? '释放路径上的调用栈不完整。' : !matchedSymbols ? '缺少匹配的内核符号，释放函数的调用方还不能确认。' :
        '没有找到能用加载区间和相邻帧同时核实的驱动返回点。',origin)
      return { cause, subject:'暂时无法定位', basis:'none',confidence:'low',reasons,limit,
        next:'记录蓝屏前正在进行的设备操作，把原始内核转储和复现步骤交给维护者核对释放路径。',
        followUp:finding?.next }
    }
  }
  const power=readPower(check,items)
  if (power) {
    add('超时的是一条“' + power.operation + '”请求。已核对请求地址和当前设备层。',stop,power.id,power.symbolId)
    add('这个设备层的驱动对象指向已加载的 ' + power.file + '。',power.id,power.imageId)
    if (validAuto && key(validAuto)!==key(power.file)) {
      add('调试器另列出 ' + validAuto + '，需要核对它们在同一设备路径上的关系。',automatic?.id)
      return {cause,subject:'暂时无法定位',basis:'conflict',confidence:'low',reasons,
        limit:'设备层与自动分析指向不同驱动，不能直接指定责任模块。',
        next:'记录发生蓝屏时的外设和电源操作，交给设备驱动维护者核对该请求的完成路径。'}
    }
    const system=kernel.test(key(power.file))
    return {cause,subject:system?'暂时无法定位':power.file,basis:system?'system':'power',
      confidence:system?'low':'medium',reasons,
      limit:'可以确认请求经过的设备层。上下游驱动或设备本身仍可能是等待的原因。',
      next:'固定外设和系统版本，在测试机空闲和有负载时分别重复同一电源操作，记录卡住的阶段和复现次数。'}
  }
  const kind = check.code === '0x7e' || check.code === '0x1000007e' ? '异常' : '故障'
  if (exceptionStatus(check) === 'c0000096') {
    add('处理器拒绝执行当时的指令，Windows 因此停止运行。',stop)
  }
  if (where && owner) {
    add(kind + '指令落在 ' + where + ' 的加载范围内，距模块起点 ' + owner.offset + '。',stop,owner.id)
  }
  if (context && (context.rip === 'match' || context.exception === 'match')) {
    add((complete && context.exception === 'match' ? '异常记录和保存的指令指针都' :
      context.rip === 'match' ? '保存的指令指针' : '异常记录') + '与停止码中的地址一致。', stop, context.id)
  }
  if (context?.access && context.exception === 'match' && exceptionStatus(check) === 'c0000005') {
    const operation = context.access === 'read' ? '读取' : context.access === 'write' ? '写入' : '执行'
    add('异常记录表明，冲突发生在尝试' + operation + '内存时。',context.id)
  }
  let instructionReason: Reasons[number] | undefined
  if (context?.instruction && native && !disagree && !mismatch) {
    const op = context.operand === 'system_register' ? '，涉及处理器的控制或调试寄存器' :
      context.operand === 'segment_register' ? '，涉及段寄存器' : context.operand === 'memory' ? '，含有内存操作数' : ''
    instructionReason = { text:'现场指令 ' + context.instruction.toUpperCase() + op + '。',evidenceIds:[context.id] }
    reasons.push(instructionReason)
  }
  if (trap) {
    add(kind + '地址与陷阱帧的返回地址相同。下一帧是 ' + trap.module + (trap.offset ? '+' + trap.offset : '') +
      (trap.count > 1 ? '，连续 ' + trap.count + ' 帧都在该模块。' : '。'),stop,trap.id)
  }
  if (mismatch || disagree || conflict) {
    if (record && !context) add('现场记录与停止码给出的故障地址不一致。',stop,record.id)
    if (context?.ambiguous) add('故障地址同时落在多个模块范围内。',context.id)
    if (context?.rip === 'mismatch') add('保存的指令指针与停止码给出的故障地址不同。', stop,context.id)
    if (context?.exception === 'mismatch') add('异常记录中的异常码或地址与停止码参数不同。', stop,context.id)
    if (disagree) add('引擎查询和模块区间给出的指令归属不一致。',context?.id,table?.id ?? images[0]?.id)
    if (conflict && trap && owner && (key(trap.module) !== key(owner.name) ||
        (trap.offset && hex(trap.offset)!==hex(owner.offset)))) add('栈上的位置与地址范围定位结果不同。',trap.id,owner.id)
    if (validAuto && (otherCandidate || (where && key(validAuto) !== key(where)))) add('自动分析另指向 ' + validAuto + '。',automatic?.id)
    return {cause, subject:'暂时无法定位', basis:'conflict', confidence:'low', reasons,
      limit:'不同证据指向不一致，不能直接指定责任驱动。',
      next:'保留这份转储和复现步骤，交给内核开发对照同一版本的故障现场与模块范围。'}
  }
  const reliableTrap = trap && trap.count >= 2 && same.length === 1 && !abbreviated && !context?.unmapped &&
    (owner || !same[0]!.numeric || (ip !== undefined && check.parameters[ip]?.startsWith('[ADDR_')))
  const name = where ?? (reliableTrap ? same[0]!.image : undefined)
  const offset = owner?.offset ?? trap?.offset
  if (name && kernel.test(key(name))) {
    return {cause,subject:'暂时无法定位',basis:'system',confidence:'low',reasons,
      limit:'异常出现在系统组件内，不能据此认定 Windows 或调用它的驱动有缺陷。',
      next:'记录蓝屏前最后一次操作和最近变动的驱动版本，保留同场景的第二份转储，对照系统调用前的路径。'}
  }
  if (name) {
    const rows = images.filter(e=>key(e.image) === key(name))
    const row = rows.length === 1 ? rows[0] : undefined
    const version = native && context?.version
    const identity = [version && '文件版本 v' + version, row?.build && '构建标识 ' + row.build].filter(Boolean).join('，')
    if (!owner || identity) add('崩溃时已加载 ' + name + (identity ? '，' + identity : '') + '。',row?.id ?? same[0]?.id,version ? native?.id : undefined)
    const confidence = owner && complete && matchedSymbols && !abbreviated ? 'high' :
      (reliableTrap || (owner && (!!owner.image || context?.rip === 'match' || context?.exception === 'match'))) ? 'medium' : 'low'
    const location = name + (offset ? '+' + offset : '')
    if (owner && complete && matchedSymbols && !abbreviated && trap?.entry && reliableTrap && /\.sys$/i.test(name)) {
      const unloaded = unloadedCount(name,items)
      const entry = 'Windows 正在加载并初始化这个驱动。其调用链直接接到 PnpCallDriverEntry 和 IopLoadDriver。'
      const phaseReason = {text:entry,evidenceIds:[trap.id]}
      reasons.unshift(phaseReason)
      const status = exceptionStatus(check)
      const registerAccess = status === 'c0000096' && context?.operand === 'system_register'
      const primary: Reasons = instructionReason ? [instructionReason] : []
      if (unloaded && row) primary.push({text:'另有 ' + unloaded + ' 条同名映像的卸载记录，值得对比首次与再次加载。',evidenceIds:[row.id]})
      const supporting = reasons.filter(r=>!primary.includes(r))
      const ordered = [phaseReason,...primary,...supporting.slice(1)]
      return {cause: '驱动初始化时发生' + (status ? (exceptionCodes[status] ?? '未处理的异常') + '（0x' + status.toUpperCase() + '）' : '异常') + '。',
        subject:name,offset,basis:'mapped',phase:'driver_entry',confidence,reasons:ordered,
        limit: (registerAccess ? '已定位到寄存器访问，仍需核对当时的处理器状态和访问条件。' :
          status === 'c0000096' && !context?.operand && context?.instruction?.toLowerCase()==='mov' ?
          '异常码来自现场记录。仅凭 MOV 这个指令名，不能断定访问了哪一种寄存器。' : '已确认故障发生在初始化路径，仍需区分驱动自身和传入状态。') +
          (unloaded ? '同名卸载记录不能证明是同一版本。' : ''),
        next: '在同一台测试机上固定系统和驱动版本，对比重启后首次执行原操作与随后重复执行，记录第几次、哪一步蓝屏。',
        followUp: '按' + (identity || '驱动的同一构建') + ' 还原 ' + location + ' 对应的初始化函数，核对' +
          (registerAccess ? '寄存器访问条件及' : '') +
          (unloaded ? '上次退出时的清理与再次初始化时的状态。' : '故障指令与初始化参数。') }
    }
    return {cause,subject:name,offset,basis:owner?'mapped':'trap',confidence,reasons,
      limit:owner ? '已定位到出错位置。调用方传入的状态也可能导致这里出错。' :
        '这是栈上的偏移。要确认实际出错的指令，还需核对原始转储中的异常现场。',
      next:identity ? '附上蓝屏前的操作，把 ' + location + ' 和' + identity +
        ' 发给维护者，用同一构建的符号确认对应函数。' :
        '记录 ' + name + ' 的版本和蓝屏前的操作，把 ' + location + ' 交给模块维护者对照同一构建核查。'}
  }
  if (finding && (ip === undefined || !trap)) {
    const plain:Record<string,string> = {
      '0x7e':'已读到异常发生时的位置，但没有可靠的模块范围能与它对应。',
      '0x3b':'系统服务执行时出现异常，单凭异常类型无法区分服务本身和调用它的驱动。',
      '0x50':'系统尝试访问无效内存，当前记录没有把这次访问关联到具体驱动。',
      '0xa':'错误发生在高优先级内核操作中。单凭被访问的地址不能定位发起访问的模块。',
      '0xd1':'可以确认驱动访问内存时出了问题。当前记录不能指明是哪一个驱动。',
      '0x133':hex(check.parameters[0])==='1'?'高优先级任务累计占用过久。蓝屏那一刻正在运行的模块可能只执行了其中一小段。':
        '有一次中断处理或延后执行的任务用时过长，需要确定当时处理的设备操作。',
      '0x124':'Windows 硬件错误记录标记了严重故障，仍需核对同一时刻的硬件事件来区分部件。'
    }
    const detail = check.code==='0x7e' && !addressKey(check.parameters[1])
      ? '系统线程发生异常，但没有读到完整的故障指令地址。' : plain[check.code] ?? finding.detail
    add(detail,...finding.evidenceIds)
  }
  if (validAuto && !abbreviated && !trap && check.code !== 'unknown' &&
      (!images.length || images.some(i=>key(i.image) === key(validAuto)))) {
    add('调试器将 ' + validAuto + ' 列为候选，目前没有直接的指令归属证据。',automatic?.id)
    return {cause,subject:validAuto,basis:'automatic',confidence:'low',reasons,
      next:'记下 ' + validAuto + ' 的版本和蓝屏前的操作，在测试机上用相同操作比较前后两个版本。',
      limit:'自动分析提供排查方向，不能单独证明驱动负有责任。'}
  }
  if (!reasons.length) add(stop ? '转储中能读到停止码，未找到与故障地址对应的可靠驱动记录。' :
    '文件中未取得可用的停止码，单独一个栈帧不足以定位故障。',stop)
  const next:Record<string,string> = {
    '0x9f':'记录蓝屏前是否发生睡眠、唤醒或插拔外设。保持设备连接不变，比较空闲和有负载时的复现次数。',
    '0x124':'导出蓝屏前后五分钟内的 WHEA-Logger 系统事件，与本次硬件错误一起交接。',
    '0x133':'记录蓝屏前的操作和外设，在测试机上一次只改变一个负载条件，比较相同时间内的复现次数。',
    '0x7a':'查蓝屏前后的磁盘和存储控制器事件，记录磁盘状态及错误码。',
    '0x1a':'记录内存占用、最近的硬件或驱动变动，保留同场景下的第二份转储做对照。',
    '0xef':'在事件查看器中查蓝屏前的应用崩溃和服务退出记录，附上时间与进程名。',
    '0x101':'记录当时运行的负载和系统版本，在同一测试机空闲时重复相同操作做对照。',
    'unknown':'确认文件来自出现蓝屏的那台机器，重新复制 Windows 目录下的 MEMORY.DMP 后再试。'
  }
  return {cause,subject:'暂时无法定位',basis:'none',confidence:'low',reasons,
    limit:abbreviated?'调用栈不完整，不能把栈上的模块直接当作故障源。':'缺少把故障现场指向某个驱动的证据。',
    next:next[check.code] ?? '记录蓝屏前最后一次操作和系统版本，保留同一场景下的另一份转储，交给维护者比对故障位置。'}
}
