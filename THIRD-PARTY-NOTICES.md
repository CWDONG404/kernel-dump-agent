# 第三方组件与许可

## Microsoft Debugging Platform

构建脚本从 NuGet 获取下列 x64 调试组件，版本固定为 `20260319.1511.0`。应用使用 DbgEng 读取内核转储，在开启公共符号下载时使用 SymSrv。

| NuGet 包 | SHA-256 |
| --- | --- |
| [Microsoft.Debugging.Platform.DbgEng](https://www.nuget.org/packages/Microsoft.Debugging.Platform.DbgEng/20260319.1511.0) | `875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE` |
| [Microsoft.Debugging.Platform.SymSrv](https://www.nuget.org/packages/Microsoft.Debugging.Platform.SymSrv/20260319.1511.0) | `8D24440267581038DE0101B36C0D75DAF7F063D86F3D6ADCA61038C236DF7CE7` |

安装包附带上游提供的 [Windows SDK 许可](https://aka.ms/WinSDKLicenseURL)，位于 `resources/native/LICENSE-Microsoft-Windows-SDK.rtf`。原生依赖清单见同一目录下的 `dbgeng-runtime.json`。

## 桌面运行时与界面

Electron 和 Chromium 的许可文件位于应用目录的 `LICENSE.electron.txt` 和 `LICENSES.chromium.html`。React、React DOM、Scheduler、Lucide React 和 Zod 的许可随应用放在 `resources/licenses` 中。

具体版本由 `package-lock.json` 锁定。本仓库不包含微软 DLL、Electron 发行包或调试符号。
