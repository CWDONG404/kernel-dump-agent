# 如何验证一份报告

可以先看[离线 HTML 示例](example-report.html)，再从仓库根目录复现。以下步骤使用合成数据，不要求真实转储和服务商密钥。

## 五分钟试读

1. 在侧栏点「合成示例」。概览显示 `0x9F`、部分符号缺失和候选模块 `samplebus.sys`。
2. 点证据 **01** 和 **06**。第四个参数和未完成的 IRP 应使用相同的 `[ADDR_003]`。尝试「查看原文」，随后切回脱敏视图。
3. 打开「调试证据」，搜索 `poaction`，应只剩对应的一条记录。再从「分析记录」点编号，检查能否回到证据。
4. 在「复核预览」取消勾选自动分析摘要，切换到「请求 JSON」。`ev-005` 应从正文消失，示例的发送按钮保持禁用。
5. 导出 HTML 和 JSON。离线打开 HTML，点报告里的证据编号。导出文件仍含全部七条示例证据，文件名与原始地址已过滤。

## 自动检查

按[首页说明](../README.md#本地运行)准备依赖，随后在 Windows x64 上运行。

```powershell
npm run verify
npm run dist
npm run test:package
```

| 检查 | 入口与覆盖内容 |
| --- | --- |
| 停止码 | [参数分支](../tests/triage.test.ts) 区分 [0x9F](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure) 的 IRP 阻塞和 PnP 同步超时，也区分 [0x133](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x133-dpc-watchdog-violation) 的单次与累计超时。 |
| 任务和数据 | [编排测试](../tests/orchestrator.test.ts) 覆盖并发启动、取消、意外退出恢复、损坏记录及引用失效后的回退。并发用例让八个读取者持续刷新同一会话，同时逐条写入九十条事件，检查进度和最终顺序。 |
| 模型复核 | [请求测试](../tests/kimi-request.test.ts)、[响应测试](../tests/transport.test.ts)与[隐私测试](../tests/privacy.test.ts) 检查请求范围、过期和重放、分段中文、损坏响应及导出转义。 |
| 原生进程 | [原生测试](../scripts/smoke-native.mjs) 将无效协议、未认可的符号源、异常缓存路径和损坏的转储交给实际的 `dump-engine.exe`。 |
| 桌面交互 | [界面测试](../scripts/ui-runner.cjs) 在独立临时目录启动 Electron，测试窄窗和宽窗下的操作，保存并移除一次性测试密钥，使用进程内模拟响应核对预览和最终请求。 |
| 打包内容 | [归档检查](../scripts/check-package.mjs) 检查应用文件、原生依赖和许可证，再由 Electron 直接加载打包归档进行交互回归。 |
| 提交范围 | [提交检查](../scripts/check-privacy.mjs) 检查 Git 索引和已跟踪文件的改动，拒绝常见敏感文件、密钥模式、非预期二进制和含文本元数据的截图。 |

界面测试把截图和导出写入 `release/verification`。测试会覆盖这个目录下同名的测试产物，不会读取日常使用的历史和密钥。仓库仅收录人工复查过的三张截图和一份合成 HTML。

## 验证边界

集成测试使用模拟服务，不能证明线上帐号有模型权限。损坏转储测试只能确认拒绝路径。要评估真实定位质量，还需要在适当的隔离环境内，使用有授权、有已知结论的内核转储，人工比对停止码、关键栈帧和候选模块。请勿将此类样本提交到仓库。

本仓库的安装程序构建默认不提供代码签名。归档测试没有执行系统安装、卸载或验证签名信任链。
