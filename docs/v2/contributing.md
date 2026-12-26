# 从干净克隆开始贡献

推荐在 Windows x64 本机固定盘的独立目录工作。使用 x64 Node.js 24、npm 和 Git，项目声明的 Node.js 下限为 22.13.0。原生编译另外需要 PowerShell 7（`pwsh.exe`）、Visual Studio Build Tools 和 Windows SDK。以下命令在仓库根目录的 PowerShell 中运行，使用 `npm.cmd` 可避免 PowerShell 脚本执行策略影响 npm 启动。

## 第一次运行

只改规则、报告、数据结构或界面源码时，可以先完成第一组检查。

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run analyze -- --demo
```

`npm ci` 按锁文件重新安装依赖，会替换现有 `node_modules`。缺少本地缓存时会联网。保留开发依赖与平台可选依赖。`check` 依次运行类型检查、单元测试和 Git 隐私扫描，需要完整 Git 工作区。内置 CLI 回放使用合成材料。以上步骤均无需下载 Windows 调试库、安装桌面运行时、提供模型凭据或导入转储。

要打开桌面开发版，再执行以下步骤。

```powershell
npm.cmd run runtime:install
npm.cmd run check:runtime
npm.cmd run dev
```

锁定的 Electron npm 包与 Windows 二进制运行时分开安装。首次运行 `runtime:install` 可能下载 Electron，之后会自动执行一次预检。再次执行 `npm ci` 后，请重新执行 `runtime:install`。开发、桌面验收和分发入口会先离线检查版本、启动文件、x64 机器类型和部分必要资源，发现缺失时提前退出。检查不启动 Electron，也无法验证全部运行文件或签名。取消 `ELECTRON_EXEC_PATH`、`ELECTRON_OVERRIDE_DIST_PATH` 等覆盖后再使用这些入口。

开发版默认使用 `%LOCALAPPDATA%\KernelDumpAgentV2-Dev`，安装版与 ZIP 使用 `%LOCALAPPDATA%\KernelDumpAgentV2`。案件、模型设置、授权和浏览器状态随目录分开。先前开发版写入安装版目录的数据仍在原处，不会自动读取、复制或迁移。测试工具显式传入的 `--user-data-dir` 优先，且仍需通过本机目录检查。请始终为隔离测试指定独立空目录。

## 启用本机调试

通过 Visual Studio Installer 安装 VS 2022 或更新实例中的 MSBuild、**MSVC v143 x64/x86 Build Tools** 和 Windows 11 SDK。新版本 Visual Studio 默认安装的工具集可能不同。先运行纯预检，成功后再构建。

```powershell
npm.cmd run check:native
npm.cmd run native:build
```

预检按实例从新到旧选择同一份安装中齐备的 MSBuild、v143 平台定义、14.3x 或 14.4x 编译器、链接器和 dumpbin，并检查已安装 SDK 的关键头文件和 x64 库。它只打印选中的版本，不还原依赖、不编译程序。若某个组件缺失，请修改同一套安装。记录预检版本便于复核结果，脚本不会替你固定系统工具链或保证跨机器逐字节一致。

`native:build` 先做同样的预检，再根据需要从微软 NuGet 与 SDK 许可地址取得指定版本的输入，核对 SHA-256、构建 x64 调试进程并检查运行库依赖。请先阅读 [第三方说明](../../THIRD-PARTY-NOTICES.md)。仅需准备构建缓存时可单独运行 `npm.cmd run native:restore`。已取得经审核的缓存后，可明确禁止还原脚本联网。

```powershell
npm.cmd run native:restore -- -Offline
npm.cmd run native:build -- -Offline
npm.cmd run test:engine
```

`-Offline` 只约束本次调试库和许可的还原。缓存缺失或不符会报错。Electron、npm 和安装器工具各有独立缓存。原生引擎生成在 `resources/native`。缺少它时，开发版可用于合成回放，实读转储和依赖本机文件核验的功能受限。构建后重启开发版。参见 [原生调试引擎](native.md)。

## 选择验证层级

| 目标 | 命令和范围 |
| --- | --- |
| 只验证开发环境、输出隔离和隐私规则 | `node --import tsx --test tests/v2-contributing.test.ts tests/v2-cli-privacy.test.ts`，只使用临时合成目录、固定样例和内置回放 |
| 核对 V2 编译输出 | `npm.cmd run build` 做类型检查并生成 `out`。它不会编译原生引擎或安装 Electron |
| 核对 V1 兼容性 | `npm.cmd run test:legacy` 把旧版的主进程、预加载和界面写到 `.tmp/legacy-out` 并运行旧版窗口验收。V2 的 `out` 保留 |
| 核对合成调查、网关和桌面流程 | 完成运行时和原生准备后运行 `npm.cmd run verify`。这组命令包含编译、临时回环服务和真实桌面窗口，不需要外部模型 |
| 核对分发 | 运行 `npm.cmd run dist`，再运行 `npm.cmd run test:package`。安装器工具首次使用可能联网。产物核验、安装载荷启动和干净系统实际安装的区别见 [分发验收](distribution.md) |

## 提交前检查

只提交代码和可公开复现的合成材料。勿附真实转储、私有驱动、PDB、案件数据库、模型设置、调查报告、缺陷摘要或命令行实读输出。模型联调、公开符号缓存和自有实验样本均不属于首次贡献的必要步骤。

1. 先用合成输入让缺陷在原逻辑上重现，再记录修复后的测试命令和结果。注明未运行的 Windows、桌面或安装器检查。
2. 人工复核差异与新增文件，特别是图片中的文字和路径。只允许按项目命名的合成 PNG，自动检查无法阅读图片内容。
3. 选好待提交文件后再运行 `npm.cmd run check:privacy`。扫描对象是 Git 索引和已跟踪文件的工作区改动，不含未跟踪文件。可加 `-- --history` 复核 Git 历史。默认不读取本机模型凭据。

扫描器会识别具体的导出格式，包括带 npm 横幅的实读 CLI 记录、多次追加的记录和粘贴的缺陷摘要。任意改写、节选和截图仍可能漏检，不能用自动通过替代人工确认。
