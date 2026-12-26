import type { NativeOpen } from './native'

export interface DebugCheck {
  query: string
  purpose: string
  parameter?: number
}

/**
 * 这里生成外部 WinDbg 的手工核对清单，内置引擎不会接收文本命令。
 * 指针只由本样本的原始参数解析。文件名、来源路径、模块、日志、模型文字不能成为命令。
 */
export function windbgChecks(open?: NativeOpen) {
  const list: DebugCheck[] = [
    { query: '.bugcheck', purpose: '先确认停止码和四个参数与本样本完全一致。' },
    { query: 'lm', purpose: '核对已加载模块的地址范围及实际符号状态。' },
    { query: 'kv', purpose: '在改变上下文之前保留当前线程的停止栈。' }
  ]
  if (!open) return list
  const number = (i: number) => {
    const raw = open.args[i - 1]
    if (typeof raw === 'string' && /^0x[0-9a-f]{1,16}$/i.test(raw)) return BigInt(raw)
  }
  function check(op: string, parameter: number, purpose: string) {
    const pointer = number(parameter)
    // 空值、特殊哨兵、未核实的非规范地址不生成带参建议。
    if (
      !pointer ||
      pointer === 0xffffffffffffffffn ||
      (pointer >= 0x800000000000n && pointer < 0xffff800000000000n)
    )
      return false
    list.push({ query: op + ' 0x' + pointer.toString(16), parameter, purpose })
    return true
  }
  if (open.code === 0x9f) {
    if (number(1) === 3n) {
      check('!irp', 4, '核对受阻请求的操作、当前栈层、设备与完成例程。')
      check('!devstack', 2, '从 PDO 对照附加链。出现于链中不代表应负责。')
    }
    if (number(1) === 4n) {
      check('!thread', 3, '核实 PnP 持锁线程对象、等待状态和栈。若对象缺页，保留缺口。')
    }
  }
  if (open.code === 0x7e || open.code === 0x1000007e || open.code === 0x3b) {
    const thread = open.code !== 0x3b
    if (thread) check('.exr', 3, '核对异常代码、地址与异常参数。')
    if (check('.cxr', thread ? 4 : 3, '读取并切换调试器寄存器上下文。确认成功后再看下一条。'))
      list.push({ query: 'kv', purpose: '核对保存的异常栈，与前面的停止栈分开回填。' })
  }
  return list
}
