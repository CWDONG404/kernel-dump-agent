// 仅在能辨认参数分支时提供字段名。无分支信息时保留 Arg 序号。
export function argumentLabels(code: string, first?: string): string[] {
  const part = first?.replace(/^0x/i, '').replaceAll('`', '').replace(/^0+(?=.)/, '')
  switch (code.toLowerCase()) {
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
