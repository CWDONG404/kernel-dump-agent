import type { Sample } from './case'
import type { NativeModule, NativeSymbolState } from './native'

// 在渲染进程与重载入口采用相同的范围。顺序稳定，优先内核、异常地址、活动请求和前 8 帧。
// 最多 12 个，仅决定重载顺序，不暗示驱动责任。单模块重载仍可单独指定任意已加载映像。
export function importantModules(s: Sample): string[] {
  const loaded = new Set(s.modules.filter((m) => m.loaded).map((m) => m.id))
  const ids = [
    s.modules.find((m) => m.loaded && /^(nt|ntoskrnl|ntkrnlmp)(?:\.(?:sys|exe|dll))?$/i.test(m.name))?.id,
    s.fault?.value.moduleId,
    ...(s.power?.value.layers.map((l) => l.moduleId) ?? []),
    ...s.stacks.flatMap((st) => st.value.frames.slice(0, 8).map((f) => f.moduleId))
  ]
  return [...new Set(ids.filter((id): id is string => !!id && loaded.has(id)))].slice(0, 12)
}

// 早期协议将缺 CodeView 也显示为 not_found。读取历史时保留原文，只细化视图的解释。
export function symbolStatus(m: NativeModule): NativeSymbolState {
  return m.symbolState === 'not_found' && (!m.pdbGuid || m.pdbAge === undefined) ? 'no_identity' : m.symbolState
}
