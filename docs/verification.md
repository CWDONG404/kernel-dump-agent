# 如何验证一份报告

> 本文说明 V1 报告。当前版本请看 [V2 验证记录](v2/verification.md)和[报告核对](v2/report-evidence.md)。

## 从选文件到交接

在 Windows x64 上打开应用。默认使用本机诊断，也可以先授权 AI 联合诊断。选中转储后没有第二个「开始」步骤。

| 场景 | 期望看到的结果 |
| --- | --- |
| [合成 0x7E](images/overview.png) | 未处理的特权指令异常。故障指令落在 `ExampleIO.sys+0x3420`，异常记录与上下文吻合。没有匹配的内核符号时定位可信度为中。 |
| 合成 0x7E，保存的指令位置不同 | 仍然识别异常类型，明确指出冲突，首屏不指定责任驱动。 |
| 没有指令所属的加载映像 | 报告已知的异常和缺失的信息。普通调用栈里的第一个驱动不会被直接提名。 |
| 合成内存释放路径 | `0xC2 / 0x99` 只在加载范围和相邻栈帧吻合时显示释放调用方。对齐不符只作为排查依据，不能据此推断固定偏移或重复释放。 |
| 合成初始化路径 | 只有异常现场、同模块帧和加载入口能相互核实时提示驱动初始化。另列同名卸载记录，避免和实际加载区间混算。 |
| [电源操作超时](images/power.png) | 用匹配的 Windows 公开符号核对当前设备层，读出电源操作类别。指针或类型不符时不提名。 |
| [旧版 HTML](images/legacy.png) | 只读证据段。匿名地址相等、陷阱帧和连续的同模块栈帧可以形成线索，不用代号计算模块区间。 |
| [开启联合诊断](images/joint.png) | 可直接看到对照复测动作。需要补查时，列明新核对了哪项事实和依据编号。图中模型回复来自模拟服务。 |

点击判断旁的证据编号，检查页面是否定位到对应的模块名或偏移。复制摘要，核对停止码、复现方向和交接对象。导出 HTML 后重新打开，确认标记为「依据导出记录」，旧意见不会被当成新证据。

## Windows 0.5.0 实测

2026 年 12 月 22 日在 Windows x64 上使用成品引擎离线核对了驱动初始化异常、释放地址无效两类授权样例。检查了正常窗口与窄窗口的定位结果、证据跳转、本地对照和匿名特征。仓库只包含合成样例、合成界面与构造的测试数据。

- 验证旧记录重新打开时在内存中重算结论。对单条记录授权后，不会给下一份文件自动开启 AI。
- 使用 Kimi Code 的 `k3.1-pro` 对授权的匿名特征做实测。初始化场景给出首次与重复触发的等待时间对照。释放路径场景给出固定版本下的空闲与有负载对照。核对一致后沿用实际回复验证成品显示，没有重发原始文本。以上方案未经实机故障复现，不能据此确认缺陷责任。
- 通过隔离的服务替身检查了连续补查、授权撤回、请求失败和单条重试。成品检查覆盖了内核符号缓存、转储读取、界面和导出。未覆盖无缓存时所有网络环境下的符号下载。

### 可复现的判断依据

- [微软对 0xC2 子类型的定义](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0xc2--bad-pool-caller)区分无效释放地址和已释放内存。后者只在对应的子类型下提示。
- [内存池分配的对齐规则](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/wdm/nf-wdm-exallocatepool2)用于检查常规分配起点。[PortCls](https://learn.microsoft.com/en-us/windows-hardware/drivers/audio/introduction-to-port-class)仅作音频路径的佐证。
- [0x7E 的异常参数](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled)结合[驱动入口](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/writing-a-driverentry-routine)用于解释初始化阶段。具体证据要求见[调用路径测试](../tests/call-path.test.ts)。

## 早期版本的合成验证

2026 年 12 月 22 日在 Windows x64 上验证 0.4.0。二进制样例由[生成脚本](../scripts/fixture-dump.mjs)从空缓冲区构造，不包含用户内存。布局参考 [Rizin 的转储格式定义](https://github.com/rizinorg/rizin/blob/dev/librz/bin/format/dmp/dmp_specs.h)。

- **本地引擎**。使用 MSVC 构建的 `dump-engine.exe` 和随包 DbgEng 读取 x64 小型内核转储。覆盖正常记录、指令指针冲突、无命中映像、缺少现场、可读的断点指令页、系统服务异常、电源超时及看门狗超时。分析前后逐字节比较输入。
- **符号处理**。使用 [Winbindex](https://github.com/m417z/winbindex) 公开的 `10.0.22621.382` 映像标识构造只含 Windows 内核的样例。隔离缓存首次允许连接微软，约 13 秒命中内核符号。关掉联网后再次读取约 0.36 秒，确认直接使用缓存。这里的时间仅是一次观察。
- **电源请求**。在同一组缓存符号下读取合成 `0x9F / 3`。能识别设置电源状态的请求及其设备层。将当前位置设为越界、换成其他 I/O 请求、驱动起始地址不匹配时，全部放弃提名。
- **界面**。使用临时历史目录及模拟文件选择器，实际运行 Electron 主进程、IPC、预加载脚本、界面和原生引擎。检查 1440 × 900 和 900 × 620、长记录跳转、复制内容、导出、重读、取消、断网回退及删除记录。模型网络、系统文件对话框和剪贴板用隔离替身，不改动个人文件与剪贴板。

## 合成场景的 Kimi 联调记录

使用 Kimi Code 的 `k3.1-pro`，只发送合成样例的结构化特征。每个场景单独启动，模型每次选择的动作和措辞可以不同。

| 场景 | 实际观察 |
| --- | --- |
| `0x3B` 系统服务异常 | 首轮要求核对现场，第二轮收到保存的指令指针匹配。该停止码不适用的异常记录字段按「不适用」处理。 |
| `0x133 / 1` 累计超时 | 没有可补查的记录，首轮结束。建议保持触发步骤和外设不变，降低负载比较复现时间。 |
| `0x9F / 3` 电源请求 | 原生引擎读取合成文件，任务编排器启动联合诊断。首轮要求核对电源操作，第二轮取得「设置」类别。建议固定设备和等待时长，对照空闲与有负载时的表现。验证了最终 HTML 没有原始地址或密钥。 |

联调发现过两类问题。模型曾把未读取的异常记录误判为冲突，也曾把未知设备当成可移除外设。现在输入区分匹配、未取得和不适用，输出会拒绝部分明显与证据相悖或涉及不当操作的建议。模型生成的自然语言仍可能出错，驱动定位和可信度由本机证据决定。

## 复现命令

完成[本地构建准备](../README.md#从源码运行)后运行。常规检查不发送模型请求。

```powershell
npm run check
npm run verify
npm run dist
npm run test:package
```

首次准备指定 Windows 版本的缓存需要连接微软。只有第一条命令允许联网下载符号。其余命令使用项目下的隔离缓存。

```powershell
npm run test:symbols -- --online
npm run test:symbols -- --archive
npm run test:package -- --symbols
```

以下脚本会使用进程环境中的 `KIMI_API_KEY`，每次运行最多三次真实模型请求，可能产生费用。它们不接受用户转储路径。`test:power-live` 需要先准备前述公开符号。

```powershell
npm run test:joint-live -- service
npm run test:joint-live -- watchdog
npm run test:power-live
```

手动补充证据另有[单独的联调脚本](../scripts/test-live.ts)。使用 `npm run test:live -- power` 或 `npm run test:live -- watchdog` 时会发送手写的演练记录。提交范围可用 `npm run check:privacy -- --history` 检查。它不会理解所有业务名称，需要人工复查。

## 结果边界

这些用例验证程序能否正确处理约定的输入、拒绝缺失或冲突的证据。样本量和来源都不适合计算命中率。真实定位质量需要通过已获授权、有已知结论的转储，逐份对照故障现场、模块版本和复现结果。请勿把真实转储、导出报告或个人配置提交到仓库。
