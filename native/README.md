# 原生调试引擎

`dump-engine.exe` 是独立的 Windows x64 控制台进程。它从标准输入读取一行 `analyze.start` 请求，通过标准输出逐行写出 JSON 事件。父进程负责启动、超时、取消和会话存储。

## 执行顺序

1. 指定本机符号路径，按设置决定是否使用 Microsoft 符号服务器。仅接受固定的公共地址。
2. 通过 DbgEng 只读打开转储，确认目标为内核态且处理器为 AMD64。文件扩展名和文件头只用于初筛。
3. 优先从 [ReadBugCheckData](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/dbgeng/nf-dbgeng-idebugcontrol-readbugcheckdata) 读取停止码与四个参数，必要时回退到 `.bugcheck`。
4. 读取目标版本、模块、故障上下文堆栈，尝试自动分析。再按停止码选择固定的附加命令，具体集合见 [RunTargetedProbes](dump-engine.cpp)。
5. 完成后断开只读调试会话。若命令超时、用户取消或总时长超过 15 分钟，父进程或引擎会终止任务。每条命令的捕获缓冲区有限，截断会留下提示。

命令由 C++ 固定。模型、页面、转储文件名都不能指定新的调试命令。扩展搜索目录限定在程序自己的 `extensions` 目录。核心调试包没有附带完整的 WinDbg 扩展，`!analyze -v`、`!thread` 和 `!poaction` 等输出不能保证可用。报告会标注已识别的命令失败，并尽可能使用停止码和堆栈。

## 构建与验证

在项目根目录运行。`native:build` 会先恢复并校验依赖，无需单独下载 DLL。

```powershell
npm run native:build
npm run test:native
```

[恢复脚本](../scripts/restore-dbgeng.ps1) 将固定版本的微软 NuGet 包保存在 `.native-cache`，核对 SHA-256 后解包。[构建脚本](../scripts/build-native.ps1) 使用 MSBuild 的 Release x64 配置，把运行时、清单和许可复制到 `resources/native`。这些输出不会提交到 Git。

测试使用临时生成的损坏文件验证拒绝路径。它不读取用户历史或实际转储，也不验证真实内核堆栈的还原质量。
