export const BUGCHECK_NAMES: Record<string, string> = {
  '0x1': 'APC_INDEX_MISMATCH',
  '0xa': 'IRQL_NOT_LESS_OR_EQUAL',
  '0x1a': 'MEMORY_MANAGEMENT',
  '0x3b': 'SYSTEM_SERVICE_EXCEPTION',
  '0x50': 'PAGE_FAULT_IN_NONPAGED_AREA',
  '0x7e': 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED',
  '0x1000007e': 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED_M',
  '0x1e': 'KMODE_EXCEPTION_NOT_HANDLED',
  '0x7a': 'KERNEL_DATA_INPAGE_ERROR',
  '0xef': 'CRITICAL_PROCESS_DIED',
  '0xf4': 'CRITICAL_OBJECT_TERMINATION',
  '0x9f': 'DRIVER_POWER_STATE_FAILURE',
  '0x101': 'CLOCK_WATCHDOG_TIMEOUT',
  '0x124': 'WHEA_UNCORRECTABLE_ERROR',
  '0x133': 'DPC_WATCHDOG_VIOLATION',
  '0x139': 'KERNEL_SECURITY_CHECK_FAILURE',
  '0x154': 'UNEXPECTED_STORE_EXCEPTION',
  '0xc2': 'BAD_POOL_CALLER',
  '0xd1': 'DRIVER_IRQL_NOT_LESS_OR_EQUAL'
}

// 仅在能辨认参数分支时提供字段名。无分支信息时保留 Arg 序号。
export function argumentLabels(code: string, first?: string): string[] {
  const part = first?.replace(/^0x/i, '').replaceAll('`', '').replace(/^0+(?=.)/, '')
  switch (code.toLowerCase()) {
    case '0xc2':
      if (part === '99') return ['子类型', '待释放地址', '保留', '保留']
      if (part === '7') return ['子类型', '保留', '池头内容', '待释放地址']
      if (part === '6') return ['子类型', '保留', '池头地址', '池头内容']
      return ['子类型']
    case '0x9f':
      if (part === '3') return ['子类型', '物理设备', '诊断结构', '阻塞 IRP']
      if (part === '4') return ['子类型', '超时秒数', '持锁线程', '诊断结构']
      return []
    case '0x133':
      if (part === '0') return ['子类型', '实际节拍', '允许节拍', '诊断结构']
      if (part === '1') return ['子类型', '观察周期', '诊断结构', '保留']
      return []
    case '0xa':
    case '0xd1': return ['访问地址', 'IRQL', '操作类型', '指令地址']
    case '0x3b': return ['异常代码', '指令地址', '上下文', '保留']
    case '0x1000007e':
    case '0x7e': return ['异常代码', '指令地址', '异常记录', '上下文']
    case '0x50': return ['访问地址', '操作类型', '指令地址', '缺页类型']
    case '0x1e': return ['异常代码', '异常指令地址', '异常信息 1', '异常信息 2']
    case '0x124': return ['错误来源', '错误记录']
    default: return []
  }
}
