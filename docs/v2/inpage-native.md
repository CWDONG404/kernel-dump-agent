# 0x7E 页面调入失败的追加核验

Windows x64 的 `0x7E` 和 `0x1000007E` 共用一组停止参数。当第 1 参数是 `STATUS_IN_PAGE_ERROR`（`0xC0000006`）时，故障指令所在模块可能只是请求了无法调入的数据。应分别记录指令位置、访问目标和页面调入失败的下层状态。三者均不能单独证明某个驱动或设备负有责任。

参数含义见微软的 [0x7E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled)、[0x1000007E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x1000007e--system-thread-exception-not-handled-m) 和 [EXCEPTION_RECORD](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-exception_record) 文档。`ExceptionInformation[2]` 是异常记录内的第 3 个元素。停止参数 3 则是指向这份记录的指针。

## 两次读取的边界

1. `{"op":"fault"}` 从停止参数 3 指向的地址读取 48 字节，只到 `ExceptionInformation[1]`。核对异常码与停止参数 1、异常地址与停止参数 2，并独立检查停止参数 4 指向的保存上下文。若记录声明 3 个参数、操作可识别，就返回 `inPageStatus=available`、`access` 和 `accessAddress`。这只说明有依据尝试下一步，第三个槽可能仍然缺页。
2. `{"op":"fault","detail":"operation"}` 重新核验停止现场，读取完整的 `EXCEPTION_RECORD64` 及下层状态。目标映射和字节可读性来自同一份记录的访问地址。只对内核地址尝试读取一个字节，不返回字节内容，调用者不能传入地址或状态码。

读取使用基础包已有的 DbgEng 接口，不需要匹配 PDB、DIA、调试器扩展或网络。符号仍可能帮助解释指令位置和栈帧。转储中目标字节可读与否，不能反推崩溃当时的页权限或实际 I/O 结果。

| 现场条件 | 可采信范围 |
| --- | --- |
| 参数少于 3 个，或操作值不属于 0、1、8 | 初查分别给出 `missing_parameters` 或 `unknown_operation`，覆盖不完整，拒绝追加。第 3 个槽即使有残留值也不采信。 |
| 参数多于 3 个、记录地址不可信或前缀未读足 | 记录按 `missing` 处理并附原因，拒绝追加。超过 3 个参数属于当前版本不支持的布局。 |
| 异常码、异常地址或保存的 RIP 冲突 | 初查单独保留冲突，拒绝追加。不能用当前线程或转储头的副本填补。 |
| 前缀可读、完整记录缺页 | 初查可为 `available`，追加明确失败，无下层状态。 |
| 控制上下文缺失或内核目标字节不可读 | 追加可以保留已核实的下层状态，整次返回 `complete=false` 与原因。 |
| 第 3 个槽非规范扩展，或严重级别未达到错误 | `invalid_status` 与部分覆盖，保留独立取得的目标信息，省略 `ioStatus` 与 `ioCategory`。 |
| 第 3 个槽符合要求 | `verified` 与下表的数值及类别。未知错误只保留数值并归为 `other`。 |

操作值 0、1、8 沿用 `read`、`write`、`execute` 标签，不能由 8 推断内核页保护设置。访问违规沿用 `accessStatus`，两种状态互斥。旧记录没有 `inPageStatus` 时保持未知。

## 错误码与下一步

按 [微软 NTSTATUS 说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/using-ntstatus-values) 的 `NT_ERROR` 范围筛选 32 位值。x64 槽只接受零扩展或正确的符号扩展。代码定义见 [MS-ERREF](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-erref/596a1078-e883-4972-9bbc-49e60bebca55)。下表中的复核方向为建议，需要另行取得独立证据。

| ioStatus | ioCategory | 复核方向 |
| --- | --- | --- |
| `0xc00000b5` | `timeout` | 核对同时间窗的 I/O 延迟、超时、重试或重置记录。 |
| `0xc0000185` | `device_error` | 核对设备报告的错误、对应请求及路径，不能据此断言硬件损坏。 |
| `0xc000009d`、`0xc000000e` | `device_missing` | 核对设备是否仍可访问，区分未连接与不存在，保留原值。 |
| `0xc000009a` | `resources` | 查同期资源耗尽或请求分配失败的证据。 |
| 其他错误 | `other` | 保留已核实的状态码，等待更具体的资料。 |

两份样本的故障指令相同、下层错误不同，提示应分别检查两条失败路径。错误码相同也只能证明状态相同。它不能提供具体设备身份、请求链或因果顺序。

## 控制上下文与栈展开

`Session::SavedContext` 核对地址、结构完整性与控制标志。对 0x7E 系列，控制上下文有效且 RIP 为零、停止地址非零时，保留 `savedIP=0` 和 `contextIP=mismatch`，阻止访问违规及页面调入的目标补查。缺少控制标志时保持 `missing`。栈展开另行要求非零 RIP 与 RSP。

只有停止地址、访问违规异常地址、执行目标和保存 RIP 一致为零，同时操作为执行、控制标志与栈指针有效时，才沿用 `nullExecution` 正控。即使如此，仍不能用当前线程栈代替转移到零地址之前的调用方。

## 离线复核

在已构建原生进程的项目根目录执行以下命令。

```powershell
node.exe scripts/v2-inpage.mjs
node.exe --import tsx --test tests/v2-inpage-bridge.test.ts tests/v2-bridge.test.ts
```

第一条默认从 `resources/native` 取工作进程和 4 个基础 DLL。使用 `--isolated` 可改从 `.tmp/v2-inpage-build/bin` 取事先构建的同一组文件。每次在新建的临时目录运行，无需公开缓存。合成器仅使用本仓创建的字节，不扫描转储目录，查询结束后逐字节核对输入未改变。

重点对照为 `inPageFixture('timeout')` 与 `inPageFixture('device')`，两者只有下层错误槽不同。初查数据应完全相同，追加后应分别给出超时与设备错误。另覆盖跨页截断、异常码或 RIP 冲突、零地址执行和旧访问违规。第二条通过模拟协议帧检查主进程是否拒绝错阶段、分类与原值冲突以及虚假的完整声明。

这些自测证明固定样本上的读取与协议行为。它们无法估计真实故障中的发生率、驱动命中率或硬件根因。
