# Kernel Dump Agent 2.0.0-beta.1 · Windows x64 人工验收版

2026-12-26 · 运行代码冻结于 [d437bac](https://github.com/CWDONG404/kernel-dump-agent/commit/d437bac8c093ed5695d605de9c5cbc9699e8de3f) · [十分钟上手](usage.md) · [验证记录](verification.md) · [研发演进](EVOLUTION.md)

本轮仅在仓库公开代码和文档。两份二进制保留在本机构建目录，未上传 GitHub Release。下列 SHA-256 只对应本轮验收文件，重新构建时可能不同。制作时间采用 UTC+8。

| 本地文件 | 字节 | 生成时间 |
| --- | ---: | --- |
| `release/KernelDumpAgent-Setup-2.0.0-beta.1-x64.exe` | 116,949,092 | 22:08:27 |
| `release/KernelDumpAgent-2.0.0-beta.1-x64.zip` | 148,149,323 | 22:08:46 |

```text
7cd76ff6766a8067a48b1da73242628bda681fae01aa236959cf856e6500bfa5  KernelDumpAgent-Setup-2.0.0-beta.1-x64.exe
ef9129a56fea81d6b5e61c7119895a9fe4db7f25c10eadd03cd3a951399e386d  KernelDumpAgent-2.0.0-beta.1-x64.zip
```

在 `release` 目录执行 `Get-FileHash -Algorithm SHA256 -LiteralPath .\KernelDumpAgent-2.0.0-beta.1-x64.zip`，同样可核对安装器。摘要用于核对内容一致性，不能认证发行者。两个文件均为**未签名测试构建**。干净 Windows 沙盒的应用控制阻止了安装器启动。请遵守系统策略，勿修改安全设置。开发机上已经实际运行 ZIP，具体验收范围见[分发验证](distribution.md)。

## 与 0.5.0 相比

- 以案件持久保存 1–3 个样本、证据、调查问题、判断历史和复测。独立的 DbgEng 进程可重开，支持按样本继续追加取证。
- 优先核对 0x7E 异常记录、上下文、访问目标和调入状态，以及 0x9F 的电源请求、设备关联与 PnP 持锁线程。部分检查依赖转储所保留的页、匹配的 PDB 和类型能力。
- 本地规则可独立工作。可选模型按可用工具提出动作和引用，授权、执行和证据记录由主进程控制。三样本自主选样仍在实验中。
- 支持证据图谱、逐对反证、无蓝屏复测记录、WinDbg 手工回填、撤回及离线交接。首屏可直接试用五组实读演练和三组回放分支。

## 兼容与后续

安装器和 ZIP 包含相同的 33 个文件。基础版带 x64 原生进程和四个经核验的调试运行库，不附带 DIA、私有符号、外部 WinDbg 或模型权重。按适用许可和实际需要查阅[开发者增强](enhancement.md)与[第三方说明](../../THIRD-PARTY-NOTICES.md)。

V1 的完整代码和历史保存在 [legacy/v1](https://github.com/CWDONG404/kernel-dump-agent/tree/legacy/v1) 与 [v0.5.0](https://github.com/CWDONG404/kernel-dump-agent/tree/v0.5.0)。V2 采用独立案件目录，未提供 V1 会话自动迁移。请保留旧版导出物。卸载不会主动清除个人案件，已导出的内容需单独管理。仓库尚未选定项目开源许可。
