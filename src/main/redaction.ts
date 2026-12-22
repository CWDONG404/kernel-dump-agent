import { isIP } from 'node:net'
import type { Evidence } from '../shared/contracts'
import { commandFailed } from './triage'

// 同一份报告共用映射。地址只在本次操作中有效，映射表不落盘。
export function createRedactor() {
  const paths = new Map<string, string>()
  const addresses = new Map<string, string>()
  const alias = (map: Map<string, string>, key: string, prefix: string) => {
    if (!map.has(key)) map.set(key, prefix + '_' + String(map.size + 1).padStart(3, '0'))
    return map.get(key)!
  }

  return (input: string): string => input
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, '[SECRET_REDACTED]')
    .replace(/((?:authorization|proxy-authorization|x-api-key|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|passwd|cookie|set-cookie|密码|令牌)["']?\s*[:=]\s*)[^\r\n]*/gi, '$1[SECRET_REDACTED]')
    .replace(/\b(?:bearer\s+[^\s,;]+|(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{8,})/gi, '[SECRET_REDACTED]')
    .replace(/(?:https?|ftp|file):\/\/[^\s<>"']+/gi, '[URL_REDACTED]')
    .replace(/(?:路径|文件(?:名)?|修改时间|采样指纹|dump_file|dump file|cab_filename|file_in_cab)\s*[:=][^\r\n]*/gi, '[FILE_REDACTED]')
    .replace(/\bS-1-(?:\d+-){1,14}\d+/gi, '[SID_REDACTED]')
    .replace(/((?:Computer\s*Name|Host\s*Name|Machine\s*Name|User\s*Name|User\s*Domain|用户名|机器名|主机名|计算机名)\s*[:=])[^\r\n]*/gi, '$1[MACHINE_REDACTED]')
    .replace(/[A-Z0-9._%+-]{1,128}@[A-Z0-9.-]{1,255}\.[A-Z]{2,}/gi, '[EMAIL_REDACTED]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[PHONE_REDACTED]')
    .replace(/(?:[a-z]:[\\/]|\\\\|\\(?:Device|SystemRoot|Users)\\|\/(?:home|Users|mnt|var|tmp)\/)[^\r\n<>"|?*]*/gi, value => {
      const addressAt = value.search(/\s+(?:0x)?(?:[\da-f]{8}`[\da-f]{8}|[\da-f]{12,})\b/i)
      const path = (addressAt < 0 ? value : value.slice(0, addressAt)).trimEnd()
      return '[' + alias(paths, path.toLowerCase(), 'PATH') + ':hidden]' + value.slice(path.length)
    })
    .replace(/(?<![^\s/\\:"<>|])[^\s/\\:"<>|]{1,260}\.m?dmp\b/gi, '[DUMP_REDACTED]')
    .replace(/(?<![\w:])[\da-f:]{2,45}(?:\.\d{1,3}){0,3}(?:%[\w.-]+)?(?![\w:])/gi,
      value => value.includes(':') && isIP(value.split('%')[0]!) === 6 ? '[IP_REDACTED]' : value)
    .replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '[IP_REDACTED]')
    .replace(/\b(?:[\da-f]{2}[:-]){5}[\da-f]{2}\b/gi, '[MAC_REDACTED]')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '[GUID_REDACTED]')
    .replace(/\b(?:0x)?(?:[\da-f]{8}`[\da-f]{8}|[\da-f]{12,})\b/gi, (value, offset: number, source: string) => {
      const normalized = value.toLowerCase().replace(/^0x/, '').replaceAll('`', '')
      // 小整数常是停止码的子类型，保留数值才能读懂 Arg1。
      const display = /^0+[0-9a-f]{1,4}$/.test(normalized)
        ? '0x' + Number.parseInt(normalized, 16).toString(16)
        : '[' + alias(addresses, normalized, 'ADDR') + ']'
      // 固定列以连续空格分隔。保留下一列起点，不改变单独的参数值。
      const next = offset + value.length
      return source.startsWith('  ', next) ? display.padEnd(value.length) : display
    })
}

export function redactText(input: string): string {
  return createRedactor()(input)
}

// x64 转录会把 32 位异常码补齐为 16 个十六进制位。仅在两个确定的参数位置还原数值。
export function displayArgument(code: string, index: number, text: string) {
  if (index !== 0 || !/^0x(?:3b|7e|1000007e|1e)$/i.test(code)) return text
  const extended = text.match(/^(?:0x)?(?:00000000`?([0-9a-f]{8})|ffffffff`?([89a-f][0-9a-f]{7}))$/i)
  return extended ? '0x' + (extended[1] ?? extended[2])!.toUpperCase() : text
}

function normalizeCheck(item: Evidence) {
  if (item.category !== 'bugcheck' && item.category !== 'diagnostic') return item.content
  return item.content.replace(
    /(^[ \t]*Bugcheck[ \t]+(?:code[ \t]*[:=]?[ \t]*)?(?:0x)?0*(3b|7e|1000007e|1e)(?:[ \t]*,[ \t]*\{[ \t]*|[ \t]*\r?\n[ \t]*(?:Arguments?|Parameters?)[ \t]*[:=]?[ \t]+))((?:0x)?[\da-f]{8}`?[\da-f]{8})\b/gim,
    (_, prefix: string, digits: string, value: string) => prefix + displayArgument('0x' + digits, 0, value))
}

export function redactEvidence(items: Evidence[], scrub = createRedactor()): Evidence[] {
  return items.map(item => ({
    ...item,
    title: scrub(item.title),
    command: item.command ? scrub(item.command) : undefined,
    redactedContent: item.category === 'dump'
      ? '[文件元数据仅保留在本机]'
      : scrub(normalizeCheck(item)),
    shareByDefault: item.shareByDefault && canShare(item)
  }))
}

// 旧会话也要走同一条路径。仅用于设置调试器的命令和磁盘元数据没有诊断价值。
export function canShare(item: Evidence): boolean {
  return item.category !== 'dump' &&
    !/^\s*\.(?:extpath|sympath)\b/i.test(item.command ?? '') &&
    !!item.content.trim() && !commandFailed(item.content)
}

export function shareableEvidence(items: Evidence[]): Evidence[] {
  // 先为整份报告分配地址代号，再筛选。切换授权范围不能让同一个地址换号。
  return redactEvidence(items).filter(canShare).map(item => ({
    ...item,
    content: item.redactedContent
  }))
}
