import { acquire, type CacheOptions, type CacheResult } from './cache'
import { checkPdbHandle, MAX_PUBLIC_PDB_BYTES, type PdbVerification } from './identity'
import { SymbolError } from './network'
import { planPublicSymbols, type PublicSymbolRequest } from './requests'

export { verifyPdb, type PdbVerification } from './identity'
export {
  fetchPublicKernelImage, resolvePublicKernelImage, type PublicKernelCacheResult, type PublicKernelImageResult
} from './kernel-image'
export {
  planModuleSymbols, planPublicKernelImage, planPublicSymbols, type PublicKernelImageRequest,
  type PublicModulePlan, type PublicSymbolRequest
} from './requests'

export type PublicSymbolResult = PublicSymbolRequest & CacheResult
export type PublicSymbolOptions = CacheOptions & { onProgress?: (result: PublicSymbolResult) => void }

function requireIdentity(status: PdbVerification) {
  switch (status) {
    case 'matched': return
    case 'mismatch': throw new SymbolError(status, 'PDB 的 GUID 或 Age 与预期不符，未覆盖已有缓存')
    case 'too-large': throw new SymbolError(status, 'PDB 文件超过大小限制')
    case 'invalid': throw new SymbolError(status, '文件不是受支持的完整 MSF 7.0 符号文件，未覆盖已有缓存')
    case 'failed': throw new SymbolError(status, '未能稳定读取及核验 PDB')
  }
}

// 串行采集。无效输入和同名冲突不进入预览，执行端再按相同规则过滤一次。
export async function fetchPublicSymbols(
  requests: readonly PublicSymbolRequest[], options: PublicSymbolOptions
): Promise<PublicSymbolResult[]> {
  const results: PublicSymbolResult[] = []
  const { cacheDir, approved, signal, timeoutMs, onProgress } = options
  for (const request of planPublicSymbols(requests)) {
    const file = await acquire(request, { cacheDir, approved, signal, timeoutMs }, async (handle, currentSignal) => {
      requireIdentity(await checkPdbHandle(handle, request.guid, request.age, MAX_PUBLIC_PDB_BYTES, currentSignal))
    })
    const result = { ...request, ...file }
    results.push(result)
    onProgress?.({ ...result })
  }
  return results
}
