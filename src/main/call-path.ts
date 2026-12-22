import type { Evidence, ReportV1 } from '../shared/contracts'
import { commandFailed, hex, instructionIndex, moduleAtAddress } from './triage'

type Check = ReportV1['bugcheck']
export const key = (name: string) => name.toLowerCase().replace(/\.(sys|exe|dll)$/, '').replace(/^(?:ntkrnlmp|ntoskrnl|ntkrnlpa|ntkrpamp)$/, 'nt')
export const kernel = /^(?:nt|hal|kdcom|portcls|ks|hdaudbus|wdmaud|usbaudio2?|usbhub3?|usbport|dxgkrnl|dxgmms[12]|wdfldr|win32kfull|ksthunk|ksecdd|cng|ntdll|ntkrnlmp|wdf01000|netio|tcpip|ntfs|fltmgr|storport|stornvme|classpnp|disk|partmgr|acpi|pci|ci|clfs|volmgrx?|volsnap|mountmgr|refs|ndis|watchdog|win32k(?:base|full)?|memory_corruption|hardware|unknown)$/i
export const badStack = /incomplete stack|stack unwind information not available|following frames may be wrong|output truncated|已截断|frames below may be incorrect/i

// 非地址代号仅接受完整的 x64 值。HTML 旧报告的代号只能判等，绝不排序或反推地址差。
export const addressKey = (s?: string) => {
  if (!s) return
  if (/^\[ADDR_\d{3,8}\]$/.test(s)) return s
  return /^(?:0x)?[\da-f]{8}`?[\da-f]{8}$/i.test(s) && hex(s) !== '0' ? hex(s) : undefined
}
const token = String.raw`(?:\[ADDR_\d{3,8}\]|(?:0x)?[0-9a-f]{8}\x60?[0-9a-f]{8}|0x0)`
const kvRow = new RegExp(`^\\s*(?:[\\da-f]{1,3}\\s+)?(${token})\\s+(${token})\\s*:\\s*.*?\\s*:\\s*(.+?)\\s*$`,'i')
export const lmRow = new RegExp(`^\\s*(${token})[ \\t]+(${token})[ \\t]+([\\w.-]+)(?:[ \\t]+([\\w.-]+\\.(?:sys|exe|dll))\\b)?`, 'i')

const skipLine = /^(?:\s*$|\s*Unable to load image\b|\s*\*+\s*(?:WARNING|ERROR):)/i
const sitePattern = /^([a-z0-9_.-]{1,96})(?:![^\s+]+(?:\+0x[0-9a-f]+)?|\+(0x[0-9a-f]{1,8}))(?=\s|$)/i

function reliableStack(item: Evidence) {
  return item.category === 'stack' && !commandFailed(item.content) && !badStack.test(item.content)
}

// 仅跳过调试器自己的映像警告。遇到未知行就断开，不能拼接两个不相邻的栈段。
function frames(item: Evidence) {
  return item.content.split(/\r?\n/).filter(line => !skipLine.test(line)).map(line => {
    const row = kvRow.exec(line)
    return row ? { ret: row[2]!, site: row[3]!, label: sitePattern.exec(row[3]!) } : undefined
  })
}

export function trapLink(check: Check, items: Evidence[]) {
  const slot = instructionIndex(check.code)
  if (slot === undefined) return
  const ip = addressKey(check.parameters[slot])
  if (!ip) return
  const matches: { module: string; offset?: string; count: number; id: string; entry: boolean }[] = []
  for (const item of items.filter(reliableStack)) {
    const rows = frames(item)
    for (let i = 0; i < rows.length; i++) {
      const frame = rows[i]
      if (!frame || addressKey(frame.ret) !== ip || !/\bTrapFrame\s*@/i.test(frame.site)) continue
      const first = rows[i+1]?.label
      if (!first) continue
      let count = 1
      while (count < 32 && key(rows[i+count+1]?.label?.[1] ?? '') === key(first[1]!)) count++
      const tail = i + count + 1
      const entry = /^nt!PnpCallDriverEntry(?:\+0x[\da-f]+)?(?:\s|$)/i.test(rows[tail]?.site ?? '') &&
        /^nt!IopLoadDriver(?:\+0x[\da-f]+)?(?:\s|$)/i.test(rows[tail+1]?.site ?? '')
      matches.push({ module: first[1]!, offset: first[2], count, id: item.id, entry })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

export function unloadedCount(image: string, items: Evidence[]) {
  const lm = items.filter(e => e.category === 'modules' && !commandFailed(e.content) && !/truncated|已截断/i.test(e.content))
  if (lm.length !== 1) return 0
  const tail = lm[0]!.content.split(/^\s*Unloaded modules\s*:/im)[1]
  return tail?.split(/\r?\n/).filter(line => {
    const match = lmRow.exec(line)
    return match && (match[4] ?? match[3]!).toLowerCase() === image.toLowerCase()
  }).length ?? 0
}

export function poolAddressMismatch(check: Check, architecture: string) {
  if (architecture !== 'x64' || check.code !== '0xc2' || hex(check.parameters[0]) !== '99') return false
  const value = check.parameters[1]
  if (!value || !addressKey(value) || !hex(value)) return false
  return BigInt('0x' + hex(value)) % 16n !== 0n
}

// kv 的第二列是当前函数的返回地址，应落在下一帧所属模块内。
// 0xC2 的待释放地址是数据，绝对不能当作指令地址查模块。
export function poolCaller(check: Check, items: Evidence[]) {
  if (check.code !== '0xc2' || !['99','6','7'].includes(hex(check.parameters[0]) ?? '')) return
  const symbol = items.filter(i => i.category === 'symbols' && i.command === 'KernelSymbols').at(-1)
  if (symbol?.content.trim() !== 'Kernel symbols loaded') return
  const stacks = items.filter(e => e.category === 'stack')
  if (stacks.length !== 1 || !reliableStack(stacks[0]!)) return
  const stack = stacks[0]!
  const rows = frames(stack)
  const head = rows.findIndex(row => /^nt!KeBugCheckEx(?:\+0x[\da-f]+)?(?:\s|$)/i.test(row?.site ?? ''))
  if (head < 0 || rows.slice(0,head).some(Boolean)) return
  let start = head + 1
  while (start <= head + 4 && /^nt!ExFreePool(?:WithTag|2|WithTagPriority)?(?:\+0x[\da-f]+)?(?:\s|$)/i.test(rows[start]?.site ?? '')) start++
  if (start === head+1 || start > head+4) return
  const label = rows[start]?.label
  if (!label || kernel.test(key(label[1]!))) return
  const match = moduleAtAddress(rows[start-1]?.ret,items)
  if (!match?.image || !/\.sys$/i.test(match.image) || key(match.name) !== key(label[1]!) || kernel.test(key(match.image))) return
  let tail = start
  while (tail - start < 12 && key(rows[tail]?.label?.[1] ?? '') === key(match.name)) {
    const address = tail === start ? match : moduleAtAddress(rows[tail-1]?.ret,items)
    const offset = rows[tail]!.label![2]
    if (!address || key(address.image ?? '') !== key(match.image) ||
      (offset && hex(offset) !== hex(address.offset))) return
    tail++
  }
  const audio = /^portcls!/i.test(rows[tail]?.site ?? '') &&
    moduleAtAddress(rows[tail-1]?.ret,items)?.image?.toLowerCase() === 'portcls.sys'
  return { name: match.image, offset: match.offset, count: tail-start, audio,
    moduleId: match.id, stackId: stack.id, symbolId: symbol.id }
}
