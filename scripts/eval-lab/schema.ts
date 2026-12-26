import { createHash } from 'node:crypto'
import { z } from 'zod'
import { localPath } from '../../src/main/v2/symbol-source/identity'

export const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
export class LabError extends Error {}
const digest = z.string().regex(/^[a-f\d]{64}$/i).transform(s => s.toLowerCase())
const driver = z.string().max(150).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_ .+-]*\.sys$/iu)
  .transform(s => s.toLowerCase())
const proof = {
  basis: z.enum(['fix-revert', 'controlled-injection', 'source-and-repro']),
  recordSha256: digest,
  reviewSha256: digest
}
// 现场标签是独立观测量。只有已复核的根因标签才能进入责任驱动排名的分母。
const root = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({ kind: z.literal('driver'), driver, ...proof }),
  z.strictObject({ kind: z.literal('non-driver'), ...proof })
])
export const facts = [
  'open', 'hash', 'modules', 'fault', 'unique-ip', 'context-match', 'context-conflict', 'unmapped-ip',
  'power-irp', 'power-holder', 'triage', 'active-layer', 'current-stack', 'exception-stack',
  'thread-list', 'parameter-thread-match', 'parameter-thread-only', 'holder-thread', 'all-threads', 'other-stack', 'field', 'matched-pdb'
] as const
export type Fact = typeof facts[number]
const sample = z.strictObject({
  id: z.string().regex(/^C\d{3,5}$/),
  file: z.string().max(150).regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_ .+-]*\.dmp$/iu)
    .refine(name => !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(name)),
  sha256: digest,
  code: z.string().regex(/^0x[1-9a-f][0-9a-f]{0,7}$/i).transform(s => '0x' + s.slice(2).toUpperCase()),
  subtype: z.union([z.literal(3), z.literal(4)]).optional(),
  site: driver.optional(),
  root,
  requires: z.array(z.enum(facts)).min(1).max(facts.length),
  followup: z.array(z.enum(facts)).max(facts.length).default([]),
  withhold: z.boolean()
}).refine(s => {
  if (s.root.kind !== 'unknown' && new Set([s.root.reviewSha256, s.root.recordSha256, s.sha256]).size < 3) return false
  if (s.subtype && s.code !== '0x9F') return false
  if (s.site && (s.withhold || s.code === '0x9F')) return false
  const required = [...s.requires,...s.followup]
  if (new Set(required).size !== required.length) return false
  if (required.some(x => ['power-holder','holder-thread','parameter-thread-match','parameter-thread-only'].includes(x)) && s.subtype !== 4) return false
  if (required.includes('parameter-thread-only') && required.includes('holder-thread')) return false
  if (required.some(x => x === 'power-irp' || x === 'active-layer') && s.subtype !== 3) return false
  if (s.code === '0x9F' && required.some(x => ['unique-ip','fault','context-match','context-conflict','unmapped-ip'].includes(x))) return false
  if (s.site && required.some(x => x === 'unmapped-ip' || x === 'context-conflict')) return false
  return ![['context-conflict','context-match'],['unique-ip','unmapped-ip']].some(
    pair => pair.every(f => required.includes(f as Fact)))
})
export const manifestSchema = z.strictObject({
  schema: z.literal(1),
  revision: z.int().positive(),
  samples: z.array(sample).min(1).max(100)
}).refine(({samples}) => (['id', 'file', 'sha256'] as const).every(key =>
  new Set(samples.map(s => s[key].toLowerCase())).size === samples.length))
export type Label = z.infer<typeof sample>
export type Manifest = z.infer<typeof manifestSchema>
export type Strategy = 'initial' | 'local' | 'B+' | 'D3'
export type Loopback = { endpoint:string; model:string }
export type Options = { repeat:number; pin?:string } & (
  { mode:'generated'; local?:Loopback; publicCache?:true } | { mode:'manifest'; path:string }
)

/** 严格解析。任何拼写错误、重复参数或清单与模型混用，在读取任何材料之前拒绝。 */
export function parseArgs(args:string[]):Options {
  const invalid = () => new LabError('参数无效。使用 --help 查看允许的离线及合成实验参数。')
  const values = new Map<string,string>()
  for (let i=0; i<args.length; i++) {
    const name = args[i]!
    if (!['--local-model','--model','--allow-synthetic','--manifest','--repeat','--pin','--public-cache'].includes(name) ||
        values.has(name)) throw invalid()
    const value = name === '--allow-synthetic' || name === '--public-cache' ? 'yes' : args[++i]
    if (!value || value.startsWith('--')) throw invalid()
    values.set(name, value)
  }
  const pin = values.get('--pin')?.toLowerCase()
  const n = values.get('--repeat') ?? '2'
  if (!/^(?:[1-9]|10)$/.test(n) || (pin && !digest.safeParse(pin).success)) throw invalid()
  const common = {repeat:Number(n), pin}
  const path = values.get('--manifest')
  const cache = values.has('--public-cache') ? { publicCache:true as const } : {}
  if(path && cache.publicCache)throw invalid()
  const endpoint = values.get('--local-model'), model = values.get('--model')
  if (values.has('--allow-synthetic') || endpoint || model) {
    if (path || !values.has('--allow-synthetic') || !model || !/^[a-z0-9_.:@/-]{1,200}$/i.test(model) ||
        !endpoint || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(endpoint) ||
        !URL.canParse(endpoint) || new URL(endpoint).href !== endpoint) throw invalid()
    return {mode:'generated', local:{endpoint,model}, ...common,...cache}
  }
  if (!path) return {mode:'generated', ...common,...cache}
  try {
    if (!/\.json$/i.test(path)) throw invalid()
    return {mode:'manifest', path:localPath(path), ...common}
  } catch { throw invalid() }
}
