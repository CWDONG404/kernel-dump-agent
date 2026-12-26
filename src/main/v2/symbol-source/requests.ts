import type { NativeModule } from '../../../shared/v2/native'
import { canonicalGuid, validAge } from './identity'

export type PublicSymbolRequest = { moduleName: string; pdbName: string; guid: string; age: number }
export type PublicKernelImageRequest = { moduleName: string; timeDateStamp: number; sizeOfImage: number }

const kernelAliases = new Set(['nt', 'ntoskrnl', 'ntoskrnl.exe', 'ntkrnlmp.exe'])
const publicPairs = new Map<string, string>()
for (const name of kernelAliases) publicPairs.set(name, 'ntkrnlmp.pdb')
for (const name of ['fltmgr', 'ndis', 'ntfs', 'storport', 'tcpip', 'wdf01000']) {
  publicPairs.set(name + '.sys', name + '.pdb')
}

function simpleName(value: string) {
  return typeof value === 'string' && /^[A-Za-z0-9_.]{1,48}$/.test(value) ? value.toLowerCase() : ''
}

// 不接受调用方的 URL、任意 PDB 文件名、搜索路径或私有标识。仅创建这四个字段的副本。
// 调用方仍须先核对映像来源，拒绝已卸载、重名、来源不明及来自用户私有 PDB 的标识。
export function planPublicSymbols(requests: readonly PublicSymbolRequest[]): PublicSymbolRequest[] {
  const plan = new Map<string, PublicSymbolRequest | null>()
  if (!Array.isArray(requests) || requests.length > 16384) return []
  for (const item of requests) {
    if (!item) continue
    const moduleName = simpleName(item.moduleName)
    const pdbName = publicPairs.get(moduleName)
    const guid = canonicalGuid(item.guid)
    const age = item.age
    if (!pdbName || pdbName !== simpleName(item.pdbName) || !guid || !validAge(age)) continue
    const prior = plan.get(pdbName)
    if (prior === undefined) plan.set(pdbName, { moduleName, pdbName, guid, age })
    else if (prior && (prior.guid !== guid || prior.age !== age)) plan.set(pdbName, null)
  }
  return [...plan.values()].filter((item): item is PublicSymbolRequest => item !== null)
    .sort((a, b) => Number(b.pdbName === 'ntkrnlmp.pdb') - Number(a.pdbName === 'ntkrnlmp.pdb'))
}

export function planPublicKernelImage(request: PublicKernelImageRequest): PublicKernelImageRequest | null {
  if (!request) return null
  const alias = simpleName(request.moduleName)
  if (!kernelAliases.has(alias)) return null
  const { timeDateStamp, sizeOfImage } = request
  if (!Number.isInteger(timeDateStamp) || timeDateStamp <= 0 || timeDateStamp >= 0xffffffff ||
      !Number.isInteger(sizeOfImage) || sizeOfImage < 0x100000 || sizeOfImage > 0x8000000 ||
      sizeOfImage % 0x1000 !== 0) return null
  return { moduleName: alias === 'ntkrnlmp.exe' ? alias : 'ntoskrnl.exe', timeDateStamp, sizeOfImage }
}

export type PublicModulePlan = { symbols: PublicSymbolRequest[]; kernel: PublicKernelImageRequest | null }

// 只从本次原生模块清单生成候选。不会从手工补入的映像、实际加载的 PDB 或调试文本推导外发标识。
// 同一内核的不同别名、同名驱动、重复的模块索引都视为含糊。调用者还需确认快照完整且授权未变化。
export function planModuleSymbols(modules: readonly NativeModule[]): PublicModulePlan {
  const requests: PublicSymbolRequest[] = []
  let kernel: PublicKernelImageRequest | null = null
  if (!Array.isArray(modules) || modules.length > 32768) return { symbols: [], kernel }
  const candidates = new Map<string, NativeModule | null>()
  const indexes = new Set<number>()
  for (const item of modules) {
    if (item?.loaded !== true) continue
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= 16384 || indexes.has(item.index)) {
      return { symbols: [], kernel: null }
    }
    indexes.add(item.index)
    const pdb = publicPairs.get(simpleName(item.name))
    if (pdb) candidates.set(pdb, candidates.has(pdb) ? null : item)
  }
  for (const [pdbName, item] of candidates) {
    if (!item || item.symbolState === 'matched' || item.symbolState === 'unloaded' || item.symbolState === 'error') continue
    const isKernel = pdbName === 'ntkrnlmp.pdb'
    if (isKernel !== (item.index === 0)) continue
    const moduleName = simpleName(item.name)
    if (item.expectedFrom === 'dump' && item.pdbName && item.pdbGuid && item.pdbAge !== undefined) {
      requests.push({ moduleName, pdbName: item.pdbName, guid: item.pdbGuid, age: item.pdbAge })
    } else if (isKernel && item.expectedFrom === undefined && item.pdbName === undefined &&
        item.pdbGuid === undefined && item.pdbAge === undefined && item.pdbKey === undefined) {
      kernel = planPublicKernelImage({ moduleName, timeDateStamp: item.timestamp, sizeOfImage: item.size })
    }
  }
  return { symbols: planPublicSymbols(requests), kernel }
}

export function kernelImageKey(request: PublicKernelImageRequest): string {
  return request.timeDateStamp.toString(16).toUpperCase().padStart(8, '0') + request.sizeOfImage.toString(16)
}

export function pdbKey(request: PublicSymbolRequest): string {
  return request.guid + request.age.toString(16)
}
