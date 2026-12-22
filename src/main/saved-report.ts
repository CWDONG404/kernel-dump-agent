import { open } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { DumpMetadata, Evidence, EvidenceCategory, ReportV1 } from '../shared/contracts'
import { redactEvidence } from './redaction'
import { buildLocalReport } from './report'
import { nowIso } from './utils'

const maxBytes = 8 * 1024 * 1024
const commands = new Map<string,EvidenceCategory>([
  ['ReadBugCheckData','bugcheck'],['.bugcheck','bugcheck'],['lm t n','modules'],['lm','modules'],
  ['kv','stack'],['PowerRequest','diagnostic'],['FaultContext','diagnostic'],['KernelSymbols','symbols'],['.reload','symbols'],
  ['.reload /f nt','symbols'],['vertarget','system'],['!analyze -v','diagnostic'],['!thread','thread'],
  ['!poaction','diagnostic'],['!irpfind','diagnostic']
])
const decode = (s:string) => s.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"')
  .replaceAll('&#39;',"'").replaceAll('&amp;','&')
const invalid = () => new Error('未识别到本工具导出的蓝屏证据。请选择原始 .dmp 或包含证据的完整 HTML 报告。')

// 按文本提取本工具固定格式的证据，绝不加载页面、外链、脚本或旧版 AI 的解释。
export function fromSavedReport(id:string, html:string, dump:DumpMetadata): ReportV1 {
  if (html.length > maxBytes || !/^\s*<!doctype html>/i.test(html) ||
      !/<header><b>Kernel Dump Agent Pro\s+\/\s+(?:内核转储复核|蓝屏诊断)/.test(html) ||
      !/<footer>Kernel Dump Agent Pro \d+\.\d+\.\d+/.test(html) ||
      /<(?:script|iframe|object|embed|base|link|img|svg|form)\b/i.test(html)) throw invalid()
  const parts = html.split('<article id="ev-')
  if (parts.length < 2 || parts.length > 129) throw invalid()
  const entries:Evidence[] = []
  const seen = new Set<string>()
  for (const [i,part] of parts.slice(1).entries()) {
    const row = /^(\d{1,3})">\s*<small>(\d{2,3}) &nbsp; ([^<]{1,100})<\/small>\s*<h3>([^<]{1,180})<\/h3><pre>([^<]*)<\/pre>/.exec(part)
    if (!row || Number(row[1]) !== i || !Number(row[2])) throw invalid()
    const id = 'ev-' + row[2]!.padStart(3,'0')
    if (seen.has(id)) throw invalid()
    seen.add(id)
    const command = decode(row[3]!), category = commands.get(command)
    if (!category) continue
    const content = decode(row[5]!)
    if (content.length > 1_048_576) throw invalid()
    entries.push({id,command,category,title:decode(row[4]!),content,redactedContent:'',
      createdAt:nowIso(),shareByDefault:false})
  }
  if (entries.filter(e=>e.category==='bugcheck').length!==1 ||
      entries.filter(e=>e.command==='FaultContext').length>1) throw invalid()
  const evidence = redactEvidence(entries).map(e=>({...e,content:e.redactedContent}))
  const report = buildLocalReport(id,dump,evidence)
  if (report.bugcheck.code==='unknown' || !report.brief) throw invalid()
  report.fromHtml=true
  if (/<header><b>[^<]*合成示例/.test(html)) report.synthetic=true
  if (report.brief.confidence==='high') report.brief.confidence='medium'
  if (report.rootCause.confidence==='high') report.rootCause.confidence='medium'
  return report
}

export async function readSavedReport(id:string, path:string) {
  if (extname(path).toLowerCase()!=='.html' ||
      (process.platform==='win32' && (!/^[a-z]:[\\/]/i.test(path) || /[:\0]/.test(path.slice(2))))) {
    throw new Error('请选择本机磁盘上的 HTML 报告。')
  }
  const file=await open(path,'r')
  try {
    const info=await file.stat()
    if (!info.isFile() || !info.size || info.size>maxBytes) throw new Error('请选择不超过 8 MB 的完整 HTML 报告。')
    const data=Buffer.alloc(info.size)
    const {bytesRead}=await file.read(data,0,info.size,0)
    if (bytesRead!==info.size) throw invalid()
    return fromSavedReport(id,data.toString('utf8'),{fileName:basename(path),path:'',size:info.size,
      fingerprint:'',lastModified:info.mtime.toISOString(),architecture:'已导出证据',dumpClass:'HTML 本地重读'})
  } finally { await file.close() }
}
