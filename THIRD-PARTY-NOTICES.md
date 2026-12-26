# 第三方组件与许可

## Microsoft Debugging Platform

Kernel Dump Agent V2 的 Windows x64 应用通过自有工作进程 `dump-engine.exe` 调用 Microsoft Debugging Platform。发行目录 `resources/native` 中的四个微软组件来自 [Microsoft.Debugging.Platform.DbgEng 20260319.1511.0](https://www.nuget.org/packages/Microsoft.Debugging.Platform.DbgEng/20260319.1511.0)。

| 随应用提供的文件 | 用途 |
| --- | --- |
| `dbgeng.dll` | Windows 调试引擎 |
| `dbgcore.dll` | 调试运行库 |
| `dbghelp.dll` | 符号与调试信息接口 |
| `dbgmodel.dll` | 调试数据模型 |

© Microsoft Corporation. All rights reserved.

安装包保留上游提供的 [Windows SDK 许可文本](https://aka.ms/WinSDKLicenseURL)，位于 `resources/native/LICENSE-Microsoft-Windows-SDK.rtf`。使用、复制和分发这些组件应遵守适用的微软许可。`resources/native/dbgeng-runtime.json` 记录实际随应用提供的工作进程及依赖文件、工作进程 SHA-256 与上游包信息。NuGet 包的 SHA-256 用于检查输入包，不能代替单个 DLL 的数字签名验证。

| 构建输入 | SHA-256 | 范围 |
| --- | --- | --- |
| [Microsoft.Debugging.Platform.DbgEng](https://www.nuget.org/packages/Microsoft.Debugging.Platform.DbgEng/20260319.1511.0) | `875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE` | 开发和构建，分发文件见上表 |
| [Microsoft.Debugging.Platform.SymSrv](https://www.nuget.org/packages/Microsoft.Debugging.Platform.SymSrv/20260319.1511.0) | `8D24440267581038DE0101B36C0D75DAF7F063D86F3D6ADCA61038C236DF7CE7` | 仅开发环境的旧协议兼容测试 |

V2 安装包不含 `symsrv.dll`、`msdia140.dll`、Windows 内核映像或调试符号。PDB 加载与类型解析能力受实际运行环境限制。如未能加载匹配的符号，应用会保留可取得的模块、映像及现场证据并标明限制。用户另行取得的映像和符号遵循各自的许可与授权范围。

## 桌面运行时与界面

Electron 和 Chromium 的许可文件位于应用目录的 `LICENSE.electron.txt` 与 `LICENSES.chromium.html`。随应用打包的 JavaScript 依赖保留各自的上游许可文本。

| 组件 | 许可文本 |
| --- | --- |
| React | `resources/licenses/react.txt` |
| React DOM | `resources/licenses/react-dom.txt` |
| Scheduler | `resources/licenses/scheduler.txt` |
| Lucide React，含部分源自 Feather 的图标 | `resources/licenses/lucide-react.txt` |
| Zod | `resources/licenses/zod.txt` |

对应版本由仓库的 `package-lock.json` 锁定。开发、测试和安装包核验工具不会作为应用运行时依赖写入 `app.asar`。

## 发布核验边界

安装载荷检查会解开 NSIS 内嵌的应用文件并与本地构建逐字节比对。未签名的测试构建无法通过发布者签名确认来源。载荷一致性也不能证明已在干净的 Windows 环境完成安装、运行和卸载测试。这些验证需按具体发布版本另行记录。
