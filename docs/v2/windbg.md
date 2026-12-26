# 把单个样本交给 WinDbg 核实

选中样本，在「调查概览 → WinDbg 接管」核对样本编号、符号代次、原件路径和停止参数引用。使用独立的 WinDbg 打开同一份文件。应用只展示清单，既不接管外部调试器，也不向它注入命令。WinDbg 的网络、符号搜索路径和扩展独立配置。

依次检查下列事项。需要时选中单条命令并手工复制。没有相关证据时，保留未知。

| 问题 | 清单与依据 | 回填重点 |
| --- | --- | --- |
| 是否同一份现场 | `.bugcheck`、`lm`、`kv` | 先比四个参数、模块基址和符号状态，保存当前线程停止栈。若不一致先检查是否打开了错误文件。 |
| 系统线程发生异常 | [0x7E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled) 第三参数供 [`.exr`](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/-exr--display-exception-record-) 核对异常记录，第四参数定位寄存器上下文 | 区分指令位置、访问类型及访问目标，记录哪些内存未保留。 |
| 有保存的上下文吗 | [`.cxr`](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/-cxr--display-context-record-) 会切换寄存器上下文。[0x3B](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x3b--system-service-exception) 改用第三参数 | 只有确认切换成功后，才将下一次 `kv` 的输出标成异常栈。需要回到初始状态时可重新打开转储。 |
| 请求停在哪里 | [0x9F 子型 3](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure) 以第四参数核对 [`!irp`](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/-irp)，以第二参数核对 [`!devstack`](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/-devstack) | 分清当前栈层、完成回调、设备归属和实际交接。仅发现模块名不能证明请求被它截留。 |
| PnP 同步为什么超时 | 同一停止码的子型 4 以第三参数核对 [`!thread`](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/-thread)，第二参数是超时秒数 | 核查对象、线程和等待路径。当前 CPU 线程与目标同址仍需独立检查。 |

回填时选择样本并写明工具、上下文、原始观察和缺口。补证的原文记录接收时的打开记录编号、符号代次和版本。外部会话的来源及命令执行结果由提交者负责，应用不会把自由文本当作引擎事实。只有明确标注且成功绑定请求、模块和阶段的交接状态才能参与对应比较，仍标为人工待核。切换样本前先保存或清空本次内容。

## 撤回人工交接方向

如果误把「发送前仍在等待」标成「已交给下层」，或发现当时的证据不足，可先撤回方向。仅保存一段更正说明不会改变原来的交接判断。

1. 从「补证与复测 → 接管与回填」选中原样本，在「人工标注」旁点击原记录编号，核对当时的依据。
2. 点击「撤回交接标注」，核对样本和编号后点击「确认撤回」。不需要重新打开原件、重新加载符号、选择请求栈层或填写操作阶段。尚未提交的原文仍留在表单中，不会随撤回保存。
3. 点击新编号查看撤回记录。应用保留原文、旧判断和原有绑定信息，在当前判断中将方向改为未知。即使之后恢复了相同的符号和请求栈层，旧方向也不会重新生效。若取得新依据，可重新标注并保存。

撤回仅适用于当前样本仍在使用的人工方向。原记录已被取代、已撤回、方向本就未知，或来自合成回放的队列事件时，不能使用此操作。撤回不会更改已导出的报告或收回已发送的内容，交接时请重新生成报告。

自动验收以受控生成的转储检查清单内容、参数来源、证据跳转、长文本回填和恢复。未启动外部 WinDbg 验证具体命令在真实事故现场的输出。外部清单只接受可解析、非零的有限格式地址，不从路径、模块名或对话拼接命令。
