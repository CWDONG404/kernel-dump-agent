# Kernel Dump Agent Pro

在 Windows 上读一份 x64 内核转储。左边是停止码、候选原因和下一步该查的内容，右边是支持判断的调试输出。点证据编号即可打开来源，点带箭头的参数可追到相同地址。

[试读一份报告](#睡眠唤醒后蓝屏先查哪一条)　·　[多轮复核](#一次多轮复核)　·　[本地运行](#本地运行)　·　[数据与隐私](docs/privacy.md)　·　[验证记录](docs/verification.md)

![诊断概览。参数 4 和电源队列中的同一个 IRP 在两侧高亮显示。](docs/images/overview.png)

## 睡眠唤醒后蓝屏，先查哪一条

打开应用，点 **打开示例**。这是一份虚构的睡眠唤醒故障，不需要转储或密钥。自动分析在 **05** 里给出了 `samplebus.sys`。这就能判断是总线驱动的问题吗？

1. 看 **01**。停止码 `0x9F` 的第一个参数为 `3`，第四个参数指向被阻塞的电源请求。参见[微软的参数说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure)。
2. 点参数 4 的 `[ADDR_003]`，对照 **06**。电源队列里有同一个 IRP，状态仍为 `Pending`。参数 2 指向的设备也能对上。
3. 再看 **04**。调用栈记录了看门狗报告超时的过程。要区分设备栈中究竟哪一层还持有这条请求，还需要核查每一层的完成状态。

这里能确定的是**一条电源请求没有按时完成**。`samplebus.sys` 仍是候选。报告把这两件事分开写，交接时可以一起带上待核实的问题。

<details>
<summary>查看启动页和完整证据视图</summary>

![启动后可以拖入本机的转储，也可以直接打开内置的合成示例。](docs/images/welcome.png)

![在调试证据里搜索 poaction，可以核对命令输出、停止码参数和引用这条记录的判断。](docs/images/evidence.png)

</details>

[下载离线 HTML 示例](docs/example-report.html) 后可用浏览器打开。点击报告里的编号能跳到相应的证据，离线阅读无需启动应用。

## 一次多轮复核

在示例里点 **演练 AI 复核 → 运行离线演练**。默认会读停止码、按地址追到电源队列，再按编号补查调用栈和自动分析。点 **更改证据**，取消勾选 **06**，再跑一次。第二次只走两轮，报告会指出这条请求缺少交叉验证。

![离线演练结果。左侧可以沿三轮操作打开证据，右侧列出结论、下一步与选中的调试输出。](docs/images/loop.png)

演练使用内置规则代替模型决策，与联网复核共用[同一个 Agent Loop](src/main/agent-loop.ts)。它只读取虚构案例，不联网，也不写入历史。

打开自己的转储时，先在本机完成分析。可以直接导出，也可以点 **AI 复核**，检查允许读取的记录。多轮复核由 Kimi 选择下一步，每次最多三轮。也可切换到单次复核，一次性发送勾选的脱敏文本。

| 模型动作 | 应用执行的操作 |
| --- | --- |
| `read_evidence` | 按编号补读最多四条已勾选、尚未读过的记录。 |
| `trace_reference` | 用已读记录里的完整地址代号，查找授权范围内包含同一代号的其他记录。 |
| `finish` | 核对报告结构、引用编号、驱动名和地址代号。通过后保留本地判断和复核报告，便于切换、分别导出。 |

有新的线索时，可点 **重选证据**。应用沿用上次的勾选范围，重新确认后才发起请求。新报告通过校验后替换上次的复核意见，本地判断始终保留。需要留存旧版意见时，请先导出。

模型没有文件访问或调试命令接口。查不到匹配、读完授权范围或进入最后一轮时，只允许提交结论。无效动作、越权引用或网络错误会结束本次复核，保留本地报告。**引用检查只能核对部分事实，根因仍需人工判断。**

<details>
<summary>查看证据选择和首轮请求预览</summary>

![复核窗口显示勾选范围、脱敏文本和首轮 JSON。图中是不会联网的演练。](docs/images/review.png)

</details>

## 本地运行

使用 Windows x64、Node.js 24、PowerShell 7。原生引擎需要 Visual Studio Build Tools，包含 MSVC v143 x64 和 Windows SDK。

```powershell
npm ci --ignore-scripts
npm run runtime:install
npm run native:build
npm run dev
```

只试读示例时可以跳过 `native:build`。首次构建需要下载 Electron 和 Microsoft 调试组件。[原生构建说明](native/README.md)列出了版本与校验方式。

- **本机诊断**　独立的 C++ 进程通过 DbgEng 只读打开转储。公共符号服务器默认关闭，符号和扩展缺失会影响能得到的结论。
- **快速核对**　按 `Ctrl+F` 搜索脱敏证据。`F3` 和 `Shift+F3` 在同一条输出的匹配位置之间跳转。
- **可选的模型复核**　在「分析设置」中选择服务。已有 `KIMI_API_KEY` 环境变量的 Kimi Code 用户可直接使用，已有配置会保留。也可在应用中保存对应服务的密钥。首次使用建议先测试连接。
- **分享报告**　HTML 适合阅读与交接，JSON 适合结构化处理。两种格式都会重新脱敏，均包含本地报告的**全部证据**。内部驱动名、版本和业务上下文仍可能保留。请在发送或分享前复查[数据范围](docs/privacy.md)。

## 验证与开发

```powershell
npm run check
npm run verify
npm run dist
npm run test:package
```

`check` 检查类型、单元测试和 Git 提交范围。`verify` 继续构建引擎和桌面应用，运行原生检查和隔离界面回归。`dist` 生成 x64 安装程序，`test:package` 从应用归档重跑界面流程。上述命令不会调用付费模型。[验证记录](docs/verification.md)另列了真实 Kimi 联调的条件和观察结果。

开发过程中使用 Codex 审查操作流程、实现多轮复核、补齐回归测试，并在 Electron 里复查宽窗、窄窗与失败恢复。想从代码跟一遍模型如何参与分析，可以依次看[证据授权](src/main/consent.ts)、[循环与工具](src/main/agent-loop.ts)、[报告校验](src/main/report.ts)和[越界与中断测试](tests/agent-loop.test.ts)。

当前支持 Windows x64 离线内核转储。随包的 DbgEng 核心组件没有完整的 WinDbg 扩展。部分探针可能缺少输出。合成案例用于验证流程，不能据此估算真实故障的定位准确率。

[第三方组件与许可](THIRD-PARTY-NOTICES.md)
