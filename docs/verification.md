# 如何验证一份报告

[离线 HTML](example-report.html)和首页截图来自内置合成案例。下面把本地判断、交互回归和真实模型联调分别记录，便于复查各自能证明什么。

## 五分钟试读

1. 点「打开示例」。诊断概览显示 `0x9F`、部分符号缺失和候选模块 `samplebus.sys`。点参数 4，比较 **01** 与 **06** 中的 `[ADDR_003]`。
2. 按 `Ctrl+F`，搜索 `poaction` 或一个地址代号。查找内容按脱敏视图匹配。同一条记录内用 `F3` 和 `Shift+F3` 切换命中位置。复制时使用完整文本。
3. 点「演练 AI 复核」。默认勾选 **01、04、05、06**。首轮 JSON 只有 **01** 的正文和其他三条的目录。切换单次复核可比较正文范围。示例不能向服务商发送。
4. 回到多轮模式，运行离线演练。第一轮读取 **01**，第二轮通过参数 4 找到 **06**，第三轮补读 **04** 和 **05**。更改证据、取消勾选 **06** 再运行，应变为两轮，并指出缺少交叉验证。
5. 导出本地 HTML 和 JSON。检查 HTML 的编号跳转。两份报告均含七条合成证据。原始地址、转储文件名和本地路径不应出现在输出中。

## 停止码与本地判断

[规则与模块匹配](../src/main/triage.ts)、[参数标签](../src/shared/bugcheck.ts)和[回归用例](../tests/triage.test.ts)按同一套分支核对。下表中的链接指向 Microsoft 对各停止码的说明。

| 停止码 | 观察重点 |
| --- | --- |
| [0x9F](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure) | 参数 1 为 3 时查电源 IRP。为 4 时关注 PnP 同步超时和持锁线程。 |
| [0x133](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x133-dpc-watchdog-violation) | 区分单个 DPC 或 ISR 执行过久与高 IRQL 累计超时。 |
| [0xA](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0xa--irql-not-less-or-equal)、[0xD1](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0xd1--driver-irql-not-less-or-equal) | 结合访问目标、IRQL 与操作类型，核对参数 4 指向的指令。 |
| [0x3B](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x3b--system-service-exception)、[0x7E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled) | 分开处理异常代码和异常地址，保留首个参数中经扩展的 32 位异常代码。 |
| [0x50](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x50--page-fault-in-nonpaged-area) | 在指令地址有效时用参数 3 核对模块，结合系统版本判断访问和缺页类型。 |
| [0x124](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x124---whea-uncorrectable-error) | 核对错误来源与 WHEA 错误记录，避免从单个停止码推断具体硬件损坏。 |

只有完整指令地址唯一落在当前加载模块的 `[start, end)` 内时，才说明指令位于哪个模块。重叠、截断或已卸载的记录不作依据。自动分析指向另一个驱动时保留双方线索，并提醒核查调用关系。指令在模块内不能证明该模块导致了故障。

## 真实模型联调

2026 年 12 月 22 日使用 Kimi Code 的 `k3.1-pro` 对两组手写数据做了三次复核，合计八次模型请求。样本由[联调脚本](../scripts/test-live.ts)构造，独立于应用中的离线示例。没有读取真实转储。各场景内部单独编号。

| 场景 | 实际操作 | 当次观察 |
| --- | --- | --- |
| `0x9F`，参数 1 为 3 | 两次运行均为三轮。先读 **01**，追踪 IRP 到 **03**，再补读 **02、04**。 | 指出电源请求未完成，未确定责任驱动。两次均为中置信度，最终引用集合略有差异。 |
| `0x133`，参数 1 为 1 | 两轮。读 **01** 后补读 **02、03**。 | 识别累计超时和不完整调用栈。将样本中的驱动保留为候选，给出低置信度。 |

最初对两个场景各运行一次，核对了真实请求、动态动作、已读编号与返回内容。之后再用 `0x9F` 走通脱敏、一次性授权、模型循环、报告合并和 JSON 导出视图检查。桌面交互采用独立模拟服务，以便稳定复现异常和取消。服务未提供完整的用量字段，未估算令牌数或费用。

要自行复现，先在本机进程环境中配置 `KIMI_API_KEY`。下列两条命令独立执行，**每次运行最多三次真实模型请求，可能产生费用**。`--summary` 可选，用于在本地打印经过过滤的结论摘要。

```powershell
npm run test:live -- power
npm run test:live -- watchdog --summary
```

脚本只接受这两个场景，不接受转储文件路径。脚本的关键词检查用于发现明显偏差，不能验证完整语义。模型选择的动作和措辞可以变化。请求实现见[客户端](../src/main/kimi-client.ts)和 [Kimi 接口说明](https://platform.kimi.com/docs/api/chat)。

## 自动检查

按[本地运行](../README.md#本地运行)准备依赖后运行。下列检查使用合成输入或模拟服务，不读取日常会话或向模型发起请求。首次构建可能需要下载依赖。

```powershell
npm run verify
npm run dist
npm run test:package
```

| 项目 | 验证范围 |
| --- | --- |
| [Agent Loop](../tests/agent-loop.test.ts) | 首轮预览一致、授权快照、动态补查、无命中、预算、取消、重复编号和未读引用。 |
| [任务编排](../tests/orchestrator.test.ts) | 并发读写、意外退出恢复、取消、失败回退和重新复核后的版本保留。 |
| [模型响应](../tests/transport.test.ts)与[隐私](../tests/privacy.test.ts) | 分段中文、损坏响应、凭据与地址过滤、预览失效及导出转义。 |
| [原生引擎](../scripts/smoke-native.mjs) | 使用真实的 `dump-engine.exe` 检查无效协议、非预设符号源、异常缓存路径和损坏转储。 |
| [桌面回归](../scripts/ui-runner.cjs) | 以隔离目录启动 Electron，检查宽窄窗口、搜索定位、离线演练、模拟服务失败、再次复核、切换报告和导出。 |
| [归档检查](../scripts/check-package.mjs) | 核对版本、文件清单、原生依赖和许可证，从打包后的 `app.asar` 重跑界面流程。 |
| [提交检查](../scripts/check-privacy.mjs) | 检查 Git 索引和已跟踪文件的改动，限制常见敏感文件、密钥模式、非预期二进制和截图文本元数据。截图内容另行人工复查。 |

另可运行 `npm run check:privacy -- --history`，对本地 Git 引用可达的提交说明和文件做同类检查。该项不覆盖未跟踪文件、远端独有分支或已脱离本地引用的对象。规则通过不代表所有上下文都适合公开。

桌面测试会更新 `release/verification` 下的同名产物。仓库只保留经检查的五张示例截图和一份离线 HTML。

## 尚未覆盖

损坏样本测试只能证明原生引擎能够拒绝这些输入。评估真实定位质量还需在隔离环境内使用获授权、有已知结论的 Windows x64 内核转储，对照停止码、参数、关键帧、符号质量和责任归属。请勿将这些转储提交到仓库。

默认构建没有代码签名。归档检查未执行系统安装、卸载或签名信任链验证。
