# V2 调试运行库与开发者选装

## 何时需要选装

基础版可以读取转储元数据、模块地址范围和部分故障上下文。目标若需要 PDB 类型，例如借助 `_IRP` 成员追踪当前电源请求，仅有 PDB 文件仍可能无法得到结果。微软在 [WinDbg 版本说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/debuggercmds/windbg-release-notes) 中记录了新版 `dbghelp.dll` 对 `msdia140.dll` 的动态依赖。DIA 是解析调试信息的组件，符号文件和转储内容仍需单独提供。

**开发者选装仅面向具备适用权利、研发或测试自己 Windows 程序的用户。** 请先阅读安装目录中的 `LICENSE-Microsoft-Windows-SDK.rtf` 和[微软 Windows SDK 许可原文](https://aka.ms/WinSDKLicenseURL)，确认用途、安装方式与组织政策相符。普通技术支持、第三方分析服务等场景不应自动推定具备同等使用权。未确认适用权利时保持基础模式。

- 联网方式只向 `api.nuget.org` 请求下表所示的完整原包。该服务会看到 IP、访问时间、包名、版本及固定客户端标识。请求不会附加转储、符号键、案件、模型配置或密钥。
- 离线方式由用户选择相同版本的完整 `.nupkg`。校验失败会停止，不会切换为联网下载。不要提供单个 DLL、修改过的 ZIP 或来源不明的工具包。
- 两种方式均要求先确认授权。确认操作无权扩大微软授予的许可范围。安装不会注册 COM、修改系统 DLL、写入基础程序安装目录或复用用户的调试器环境变量。

| 核对项目 | 固定值 |
| --- | --- |
| 官方来源 | [Microsoft.Debugging.Platform.DbgEng 20260319.1511.0](https://www.nuget.org/packages/Microsoft.Debugging.Platform.DbgEng/20260319.1511.0) |
| 下载目标 | [NuGet v3 固定版本原包](https://api.nuget.org/v3-flatcontainer/microsoft.debugging.platform.dbgeng/20260319.1511.0/microsoft.debugging.platform.dbgeng.20260319.1511.0.nupkg) |
| 原包大小 | 21,999,785 字节 |
| 原包 SHA-256 | `875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE` |
| DIA 条目 | `content/amd64/msdia140.dll`，2,293,280 字节 |
| DIA SHA-256 | `3499CF0BF1EE71EE04C197C9376FA8438964B557FC172A861572CAE21ABACD36` |

## 安装与启动时的检查

[主进程实现](../../src/main/v2/enhancement/index.ts) 导出 `enhancementInfo`、`verifiedSdkLicense`、`installEnhancement` 和 `locateEngine`。自定义地址、下载头、目标路径及 DLL 选择均不向渲染器或模型开放。

1. 程序核对基础清单、x64 架构、包版本、四个调试 DLL、SDK 许可和 `dump-engine.exe`。微软文件与许可的 SHA-256 固定在代码中，项目 worker 的摘要来自随安装交付的 `dbgeng-runtime.json`。打开许可文件前可独立校验 RTF 原件。
2. 下载使用 HTTPS，校验证书，拒绝重定向、编码、分段和超出上限的响应。安装预算为 120 秒，可在发布前取消。
3. 先核对完整原包的长度与 SHA-256。只有完全一致时才验证固定 ZIP 条目和边界，限长解压已锁定的 DIA 数据，再核验解压结果。绝不按包内任意路径展开文件。
4. 在应用数据目录的 `debugger-enhancement/<包版本>-<worker SHA-256>` 下保留完整原包、许可原件、四个调试 DLL、worker 及 DIA。先在同目录树的临时目录逐一写入，完成核验再整体更名。失败时只清理能确认属于本次操作的临时文件。目标目录被篡改或包含额外 DLL 时会拒绝使用，不会覆盖现场。
5. 每次调用 `locateEngine` 都重验基础目录与当前版本的增强目录。开发构建可使用清单明确列出、与固定摘要相符的开发组件。安装版本缺少当前增强目录时使用已核验的基础运行库。worker 更新后旧目录不会自动激活，用户可以重新选择原版离线包。
6. 关闭应用后，可将对应版本的整个增强目录移出上述位置，下一次启动会恢复基础模式。案件、转储和公共符号缓存不在该目录。已选用的原包来自用户或微软，切勿随本项目发布增强目录。

本机目录要求普通、非共享、无重定向。服务拒绝 UNC、路径穿越、可识别的符号链接、目录联接、硬链接、实际路径变化和额外运行库文件。请使用本机磁盘，避免网络映射盘、云端占位文件或其他特殊重解析项。Node 的路径检查不能证明所有 Windows 文件系统过滤器行为，也无法防御拥有同一账户权限并能同时篡改安装程序、清单与文件的攻击者。公开发布仍需可信的软件签名与安装渠道。

## 为什么发布版不附带 DIA

以下是对固定版本与公开许可的工程核查，公开发布前需要按真实发行方式复核条款。

- [NuGet 清单说明](https://learn.microsoft.com/en-us/nuget/reference/nuspec#requirelicenseacceptance) 对应的原包 `.nuspec` 标明 `requireLicenseAcceptance=true`，指向微软 Windows SDK 许可。第 1(a) 条涉及开发、测试自己的程序、保留完整副本与声明等要求。本机选装保留完整包及许可，无法单靠一次确认保证特定用户或提取方式必然符合全部条件。
- [Windows SDK REDIST 调试工具清单](https://learn.microsoft.com/en-us/legal/windows-sdk/redist#debugging-tools-for-windows) 列出 `dbgcore.dll`、`dbgeng.dll`、`dbghelp.dll`、`dbgmodel.dll` 和 `symsrv.dll` 等文件。本次核查未在该清单或固定 NuGet 包的专门再分发清单中找到对独立分发 `msdia140.dll` 的明确授权。包内含此文件、调试时依赖它，都不足以单独证明再分发权。
- 即使文件列入 REDIST，也要遵守 SDK 许可第 2(a) 条对实质新增功能、原版目标代码、终端与分销条款、声明、商标、适用平台及相关责任的要求。微软组件有独立许可，项目源代码授权不能替代它。基础版仅带上述四个调试 DLL，V2 的离线原生会话无需附带 `symsrv.dll`。请勿从系统目录提取 `dbghelp.dll`，参见 [DbgHelp 版本及分发说明](https://learn.microsoft.com/en-us/windows/win32/debug/dbghelp-versions)。
- [Visual Studio 2026 REDIST](https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution) 另列出特定 DIA SDK 目录的原件。[Community 条款](https://visualstudio.microsoft.com/license-terms/vs2026-ga-community/) 包含专门的可分发代码授权和条件。[独立 Build Tools 条款](https://visualstudio.microsoft.com/license-terms/vs2026-ga-diagnostic-buildtools/) 对有效许可、开放源代码依赖用途及分发另有限制。不能将机器上存在 Build Tools、同名 DLL 或其他产品清单等同于当前 NuGet 文件的分发授权。
- 在将增强功能面向一般用户发布前，仍需通过适用的正式许可或微软书面答复确认使用和分发范围。不得将自行下载设计用于规避授权条件。

## 后装组件异常时的处理

启动以及打开新调试进程前，应用分别核验基础组件和后装组件。基础目录、程序清单或用户数据根不可信时拒绝启动调试。仅后装组件异常时，显示警告并退回可信的基础调试。不会从异常目录尝试加载文件，也不会自动删除或替换它们。

请先查看“设置 → 调试环境”中的说明，退出应用后再处理。仅当上级目录通过核验，界面才会给出需改名留存的版本目录。默认位置在 `%LOCALAPPDATA%\KernelDumpAgentV2` 下。涉及链接或权限异常时请由管理员处理。恢复目录后重新进入设置，使用原版包重新安装。没有默认 RTF 查看器时，应用会再次校验 SDK 许可并请求资源管理器定位原件。

## 验证与可复查范围

`node --import tsx --test tests/v2-enhancement.test.ts` 仅运行离线测试。完整安装测试依赖开发者已通过项目恢复的原版包、许可和 DLL，缺少材料时会明确跳过对应组。模拟网络测试通过假响应覆盖重定向、长度、截断、摘要、取消和成功路径，不会从测试自动下载组件。

另在同一 Windows 主机的独立目录执行了四种运行库配置的对照。每种分别打开自有合成的 0x7E、0x9F/3 以及未提供缓存的 0x9F/3，共 12 次。数据来自[合成转储生成器](../../scripts/fixture-dump.mjs)、[电源请求场景](../../scripts/v2-native-fixture.mjs)和微软公开的 22621.382 内核映像与 PDB。各子进程单独设置工作目录与临时目录，没有读取真实用户转储。

| 调试运行库 | 有缓存的 0x7E | 有缓存的 0x9F/3 | 无缓存的 0x9F/3 |
| --- | --- | --- | --- |
| 基础四 DLL | 能映射故障地址，无法使用内核类型 | 只有参数 | 未找到符号 |
| 基础加 SymSrv | 同上 | 只有参数 | 未找到符号 |
| 基础加 DIA | 内核 PDB 已匹配，类型可查 | 定位到合成活动层 `ExampleIO.sys` | 未找到符号 |
| 基础加 DIA 和 SymSrv | 内核 PDB 已匹配，类型可查 | 定位到合成活动层 `ExampleIO.sys` | 未找到符号 |

随后使用发布版格式的临时目录和本机固定原包实际运行选装流程，分别在安装前后重测三个场景。增强运行库从独立目录加载 DIA，能取得该版本的 `_IRP.Tail.Overlay.CurrentStackLocation` 偏移 `0xb8`。此值仅用于该合成用例的交叉核对，其他构建需重新查询类型。活动设备层不能当成驱动责任或真实故障根因。这些验证没有覆盖全新系统虚拟机、真实企业策略、在线 NuGet 下载链路或所有 Windows 版本。
