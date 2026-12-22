# Kernel Dump Agent

Windows x64 内核转储分析工具。打开一份 `.dmp`，在同一个窗口里看停止码、对调用栈、查证据，最后导出一份能追溯到调试输出的报告。

[试读示例](#从一次睡眠唤醒蓝屏说起)　·　[本地运行](#本地运行)　·　[复核与隐私](docs/privacy.md)　·　[验证记录](docs/verification.md)

![合成示例的诊断概览。左侧为本地记录，中间显示停止码和候选原因，右侧为当前引用的调试输出。](docs/images/overview.png)

## 从一次睡眠唤醒蓝屏说起

自动分析里出现了 `Probably caused by : samplebus.sys`。看到这里，能把问题交给总线驱动的维护者了吗？

先点 **01**。停止码是 `0x9F`，第一个参数为 `3`。在这个分支里，第四个参数指向被阻塞的电源请求。再点 **06**，待处理列表里也有同一个 `[ADDR_003]`。两个地址能对上，说明这条请求值得继续查。[微软对 0x9F 参数的说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure)

现在再看 **05** 提到的模块。请求还挂在设备栈上，但究竟是哪一层没有完成它，手头的输出还回答不了。报告把 `samplebus.sys` 留在候选里，也保留了缺少私有符号这条限制。

这是内置的**合成示例**。驱动名称、地址和调试文本都是虚构的。启动后点左侧「合成示例」即可跟着操作，无需转储文件或密钥。也可以将 [示例报告](docs/example-report.html) 下载到本机，用浏览器离线打开。

<details>
<summary>展开查看待完成的电源请求</summary>

![调试证据页选中了第 06 条记录，可以对照 IRP 地址和设备栈。](docs/images/evidence.png)

</details>

## 一份报告是怎么来的

| 步骤 | 实际处理 |
| --- | --- |
| 读取转储 | 独立的 C++ 进程调用 DbgEng，确认内核转储类型和 x64 架构，再读取停止码与参数。 |
| 整理证据 | 收集符号状态、模块、调用栈和固定探针的输出。`0x9F` 和 `0x133` 会根据第一个参数给出不同的核查建议。 |
| 核对判断 | 点击线索或候选原因旁的编号，可以回到引用的证据。扩展缺失、符号不全或输出被截断时，报告保留限制。 |
| 交付结果 | HTML 适合交接，点击引用可跳到对应输出。JSON 适合做对比和统计。两种格式都会重新脱敏。 |

本地报告可以直接使用。需要第二份意见时，打开「复核预览」，勾选证据，再检查将要发给 Kimi 的请求正文。模型无法向调试引擎下达命令。返回结果如果引用了未发送的证据，应用会保留本地报告。

![复核前可逐项勾选证据，切换到 JSON 查看请求正文。合成示例禁止发送。](docs/images/review.png)

**分享前请复查模块名和业务上下文。** 本地历史包含原始调试输出。规则脱敏可以遮蔽常见路径、地址和凭据，无法判断某个内部驱动名是否保密。详见[数据存放、联网时机与删除方式](docs/privacy.md)。

## 本地运行

使用 Windows x64、Node.js 24、PowerShell 7。构建原生引擎还需要 Visual Studio Build Tools，包含 MSVC v143 x64 和 Windows SDK。

```powershell
npm ci --ignore-scripts
npm run runtime:install
npm run native:build
npm run dev
```

只想试读合成示例时，可以跳过 `native:build`。首次构建需要下载 Electron 和微软调试组件。原生脚本固定了 NuGet 版本和包校验值，详见[引擎说明](native/README.md)。

- `npm run check` 检查类型、运行单元测试并扫描 Git 索引。
- `npm run verify` 继续构建引擎和应用，用合成数据运行原生与桌面回归。
- `npm run dist` 生成 Windows x64 安装包。随后用 `npm run test:package` 检查归档并在隔离目录重跑界面测试。

## AI 参与了哪些工作

开发时用 Codex 整理调试流程、实现证据与结论的联动，并补齐取消任务、恢复中断会话和导出脱敏的测试。运行时的 AI 复核由使用者逐次决定。

从代码看一次复核，可以先读[预览与确认](src/main/consent.ts)，再看[请求和响应处理](src/main/kimi-client.ts)、[引用校验](src/main/report.ts)，最后看[未发送的证据被引用时会发生什么](tests/orchestrator.test.ts)。

## 适用范围

面向离线 Windows x64 内核崩溃转储。用户态转储、其他架构和实时内核调试不在当前支持范围内。随包的 DbgEng 核心组件没有包含完整 WinDbg 扩展，部分命令可能不可用。合成示例用于演示阅读与复核流程，不代表对真实故障的定位准确率。

[第三方组件与许可](THIRD-PARTY-NOTICES.md)
