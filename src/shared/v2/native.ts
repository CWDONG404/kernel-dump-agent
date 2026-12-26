// dump-engine.exe --v2。地址与 64 位值均用十六进制字符串，绝不经 JS Number。
// 请求为扁平 JSONL，整数参数也需用十进制字符串。单个进程只拥有一个已打开的转储。
export type NativeSymbolState =
  | 'not_attempted' | 'deferred' | 'no_identity' | 'not_found' | 'mismatch'
  | 'exports' | 'matched' | 'unverified' | 'error' | 'unloaded'

export interface NativeModule {
  id: string
  index: number
  name: string
  moduleName?: string
  loaded: boolean
  base: string
  end: string // 不包含末地址
  size: number
  timestamp: number
  checksum: number
  version?: string
  versionFrom?: 'dump' | 'image' | 'engine'
  namedExports?: number // 可验证的 PE 导出表声明数量，不代表调试器已载入
  imageKey?: string // PE 存储键，TimeDateStamp(8 位十六进制) + SizeOfImage
  symbolType: string
  symbolState: NativeSymbolState
  attempted: boolean
  pdbName?: string   // 期望的 CodeView 身份
  pdbGuid?: string   // 32 位大写十六进制，无连接符
  pdbAge?: number
  pdbKey?: string    // GUID + Age(十六进制)
  expectedFrom?: 'dump' | 'image' | 'engine'
  pdbPath?: string   // 引擎实际命中的本地文件
  actualPdbGuid?: string
  actualPdbAge?: number
  actualPdbInfoAge?: number
  actualPdbDbiAge?: number
  source?: string    // 实际命中的本地根目录，不推断其下载服务
  imagePath?: string // 本机按模块时间标记和映像长度核对的候选 PE
  candidatePdbPath?: string // 已检查的候选文件，不能据此宣称调试器已加载
  candidatePdbGuid?: string
  candidatePdbAge?: number
  hasTypes?: boolean
  hasLines?: boolean
  hasGlobals?: boolean
  hasPublics?: boolean
  reason?: string
}

export interface NativeOpen {
  architecture: 'x64'
  dumpClass: string
  code: number
  args: string[]
  build: number
  loaded: number
  unloaded: number
  processors: number
  symbolPath: string
}

export interface NativePage {
  total: number
  offset: number
  nextOffset: number | null
}

export interface NativeModules extends NativePage {
  modules: NativeModule[]
  loaded: number
  unloaded: number
  missing: number[] // 本页内无法读取的模块索引
}

export interface NativeLocation {
  ip: string
  moduleId?: string
  module?: string
  rva?: string
  symbol?: string
  displacement?: string
  mapping: 'unique' | 'ambiguous' | 'missing' | 'partial'
}

export interface NativeFault extends NativeLocation {
  exceptionRecord?: 'match' | 'mismatch' | 'missing'
  contextIP?: 'match' | 'mismatch' | 'missing'
  savedIP?: string
  exceptionCode?: string
  exceptionAddress?: string
  /** 异常记录匹配位置和状态码，不一定能解释访问参数。 */
  accessStatus?: 'verified' | 'missing_parameters' | 'unknown_operation'
  /** 仅 0x7E 系列的 STATUS_IN_PAGE_ERROR。available 表示可以尝试追加核验，不代表下层状态有效。 */
  inPageStatus?: 'available' | 'missing_parameters' | 'unknown_operation' | 'verified' | 'invalid_status'
  /** 仅追加查询核实三项参数并读到有效的下层错误时返回，和引发异常的模块没有责任绑定。 */
  ioStatus?: string
  ioCategory?: 'timeout' | 'device_error' | 'device_missing' | 'resources' | 'other'
  /** 仅 0x7E 系列，保存的控制上下文、异常记录、执行目标及停止参数均为零地址。 */
  nullExecution?: true
  access?: 'read' | 'write' | 'execute'
  accessAddress?: string
  mnemonic?: string
  detailed?: boolean
  targetClass?: 'zero' | 'low' | 'kernel' | 'other'
  targetMapping?: NativeLocation['mapping']
  targetModuleId?: string
  targetPage?: 'captured' | 'unavailable' | 'not_checked' // 仅查询目标处一个字节，不能推断整页或运行时权限
}

/** 仅解释已归一化为 32 位、严重级别为错误的下层 NTSTATUS。 */
export function inPageCategory(status: string): NativeFault['ioCategory'] {
  if (!/^0x[c-f][0-9a-f]{7}$/.test(status)) return undefined
  switch (status) {
    case '0xc00000b5': return 'timeout'
    case '0xc0000185': return 'device_error'
    case '0xc000009d':
    case '0xc000000e': return 'device_missing'
    case '0xc000009a': return 'resources'
    default: return 'other'
  }
}

export interface NativeFrame extends NativeLocation {
  index: number
  stack: string
  returnAddress: string
}

export interface NativeStack {
  threadId: string // 'current' | 'exception' | 由 threads 返回的已验证线程标识
  frames: NativeFrame[]
  truncated: boolean
  contextRestored: boolean
}

export interface NativeThread {
  id: string
  address: string
  process?: string
  pid?: string
  tid?: string
  state?: number
  waitReason?: number
  current: boolean
}

export interface NativeThreads extends NativePage {
  threads: NativeThread[]
  scope: 'process_list' | 'current_only' | 'known_only' | 'unavailable'
  headSource?: 'debugger' | 'header' | 'symbol'
}

export interface NativePowerLayer {
  index: number
  current: boolean
  major?: number
  minor?: number
  device?: string
  driver?: string
  driverStart?: string
  moduleId?: string
  module?: string
  reason?: string
  powerStateType?: 'device' | 'system'
  targetState?: number
  shutdownType?: number
  completionRoutine?: string
  completionMapping?: NativeLocation['mapping']
  completionModuleId?: string
  completionControl?: number
}

// 仅检查已知子类型停止参数所指位置的首字节，不代表同页其他字节或完整结构可用。
export type ParameterReadability = 'captured' | 'unavailable' | 'not_checked'

export interface NativePower {
  subtype: number
  /** 起始字节可读或与当前 CPU 线程同址均不能单独通过此核验。 */
  threadObject?: 'verified' | 'unavailable' | 'not_checked'
  /** 只描述活动 IRP 设备在 PDO 附加链上的交叉核验。matched 不保证后续各层完整。 */
  pdoCheck?: 'matched' | 'not_seen' | 'incomplete' | 'unknown'
  parameterPages?: {
    triage: ParameterReadability
    pdo?: ParameterReadability
    irp?: ParameterReadability
    blockedThread?: ParameterReadability
  }
  detailed?: boolean
  threadState?: number
  threadWaitReason?: number
  irp?: string
  pdo?: string
  triage?: string
  currentLocation?: number
  stackCount?: number
  blockedThread?: string
  requestThread?: string
  threadId?: string
  timeoutSeconds?: number
  triageVerified?: boolean
  irpList?: string
  threadList?: string
  delayedWorkQueue?: string
  completionQueue?: string
  layers: NativePowerLayer[]
  devices: NativePowerLayer[]
}

export interface NativeLookup {
  moduleId: string
  kind: 'export' | 'type' | 'field' | 'symbol'
  name: string
  field?: string
  address?: string
  rva?: string
  size?: number
  offset?: number
  forwarded?: boolean
  from?: 'dump' | 'image' | 'engine'
}

export interface NativeData {
  open: NativeOpen
  modules: NativeModules
  fault: NativeFault
  stack: NativeStack
  threads: NativeThreads
  power: NativePower
  reload: { module: NativeModule, symbolPath: string }
  lookup: NativeLookup
  close: { closed: true }
}

export type NativeOp = keyof NativeData
export type NativeRequest = { id: string } & (
  | { op: 'open', dumpPath: string, symbolPath: string }
  | { op: 'modules', moduleId?: string, offset?: string, limit?: string }
  | { op: 'fault' | 'power', detail?: 'operation' }
  | { op: 'close' }
  | { op: 'stack', threadId?: string, limit?: string }
  | { op: 'threads', offset?: string, limit?: string }
  | { op: 'reload', moduleId: string, symbolPath?: string }
  | { op: 'lookup', moduleId: string, kind: NativeLookup['kind'], name: string, field?: string }
)

// ok 表示动作执行成功。complete 仅描述本次查询范围，分页以 nextOffset 为准。
// ok=false 时只能查看 reason 和 output。ok=true, complete=false 时 data 仍有可复用的部分证据。
export type NativeResult<Op extends NativeOp = NativeOp> = {
  id: string
  op: Op
  output: string
  elapsedMs: number
  complete: boolean
  reason?: string
} & (
  | { ok: true, data: NativeData[Op] }
  | { ok: false, data: Record<string, never>, reason: string }
)
