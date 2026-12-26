# Windows x64 分发与隔离验收

`npm run dist` 生成交互式 NSIS 安装器，按当前用户安装，允许选目录。`npm run test:package` 从安装器提取内部归档，逐项比对后再生成标准 ZIP。两份交付包含同样的应用、基础调试组件和许可文件。二者运行时都使用当前 Windows 用户的本地案件目录，ZIP 不能让案件随文件夹迁移。不要把原始转储、个人符号或密钥放在解压目录。

正式分发需要有权使用的可信签名与组织准入。测试包未签名时，部分系统会拒绝运行。**任何版本都应遵守系统应用控制策略**。在受限机器上，ZIP 中的可执行文件也受检查。请由组织按既有流程审核正式签名版本。安装包摘要只能证明文件一致，不能证明发布者身份。参见微软对 [Smart App Control](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/overview) 的说明。

## 各命令实际验证什么

仅对自己从本项目构建的包执行。均需从仓库根目录启动，路径可含空格。脚本不会执行来自任意下载目录的安装包。

```powershell
npm run dist
node scripts/check-package.mjs
node scripts/v2-verify-installer.mjs --self-test
node scripts/v2-verify-installer.mjs --zip
node scripts/v2-desktop-test.mjs --archive --without-public-cache
node scripts/v2-desktop-test.mjs --zip --without-public-cache
node scripts/v2-ui.mjs --archive
npm run test:sandbox
npm run test:sandbox -- -TestZip
```

1. `check-package` 检查主进程入口、资源与许可、Electron 组件、调试运行库和自建进程指纹。`v2-verify-installer` 从 NSIS 中核对唯一的 x64 应用归档，拒绝重复路径、链接和清单差异。加入 `--zip` 后，按同一文件清单制作 ZIP，解压到含中文和空格的目录，再逐个与安装载荷比对。不会运行安装器。
2. `--archive` 与 `--zip` 通过独立临时用户目录运行真实应用，通过正式 IPC 和生成的转储验收。文件选择、剪贴板与外部打开使用测试替身，网络模型仅限本机回环。并行使用 `--public-cache` 时必须先按[公开材料说明](public-material.md)核实缓存。`--without-public-cache` 用于桌面命令验收，不运行依赖公共符号的专项。
3. `test:sandbox` 默认只核对安装程序哈希、收据和脚本语法。`-TestZip` 在开发机通过 Windows UI Automation 实际操作 ZIP 应用，只在独立的工作区测试配置里执行合成实读、两份异常地址的补查、退出和重开历史。此路径不替换应用内任何接口，未安装专业增强。
4. 结果按轮次写入 `.tmp/installer-check` 和 `release/verification`。`latest.json` 只用来定位本机核验过的文件。正式分发前应捆绑核对最终构建的版本号与摘要，旧回执不可替代新构建证明。

## 独立安装与卸载

只有机器已具备 [Windows Sandbox CLI](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-cli) 并允许启动新的隔离实例时才能使用以下选项。脚本不会安装该组件或改动现有沙盒。宿主会临时出现 Windows 沙盒连接窗口。

```powershell
npm run test:sandbox -- -RunIsolated
```

使用[隔离配置](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file)关闭网络、剪贴板、打印机、音视频输入和虚拟 GPU。只映射本次只读的输入目录和单独的空结果目录。生成随机实例编号，在来宾账号下核对未配置的产品目录、安装程序 SHA-256、静默安装、程序文件、快捷方式、首启、补查、重开和静默卸载。最后只停止本次新建的实例。

成功与失败按检查项记录，失败的命令会保留非零退出状态。系统拒绝启动安装程序时，不能将启动被拒之后的任何项目算作通过。开发机实窗、静态载荷一致性和全新 Windows 安装是三种独立的证据。已安装时卸载默认保留本地用户记录，若需清理应事先从软件移除案件和模型凭据。
