# 原生调试引擎

> 本文说明 V1 单次调用。V2 使用独立的 [常驻调试协议](../docs/v2/native.md)。

`dump-engine.exe` 是独立的 Windows x64 控制台进程。它从标准输入读取一行 `analyze.start` 请求，通过标准输出逐行写出 JSON 事件。父进程负责启动、超时、取消和会话存储。

## 执行顺序

1. 先将 DbgEng 的符号路径设为应用本机缓存。只读打开转储，检查内核类型和 AMD64 架构。无效文件不会生成成功报告。
2. 通过 `ReadBugCheckData` 读取停止码和四个参数，必要时用 `.bugcheck` 回退。用 `lm t n` 获取加载区间，再通过 DbgEng 模块接口核对指令归属。只接受唯一命中的已加载映像。
3. 在有地址和可用内存时，把异常记录、保存的指令指针与停止码交叉核对。只有成功读取指令字节、反汇编结果完整，才记录指令助记符。对 MOV 只附加可确认的粗分类，如系统寄存器、段寄存器或显式内存操作数。引擎不输出指令字节、操作数与具体寄存器名。读取文件版本也依赖相应的数据页。
4. 读取 `vertarget`，先在本机运行 `.reload /f nt`。缓存未命中且使用者已允许联网时，才向微软符号服务请求匹配文件。随后恢复本机路径，并记录实际的内核符号匹配状态。
5. `0x9F / 3` 且有匹配符号时，从类型信息获取 IRP、设备栈及驱动对象的字段位置。核对当前层、请求类型、驱动起始地址及模块身份。任何必要字段不可用时跳过提名。
6. 用 `kv` 读取调用栈。当前分析流程不调用额外的 WinDbg 扩展，历史记录中失败的扩展输出不参与定位。调试器命令均为固定值。

结构化证据优先于符号下载。部分命令有单独的时间限制。进程中断时，只有已验证架构和已取得有效停止码的会话才允许显示已有分析。

- [停止码 0x7E](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled)和[电源状态错误 0x9F](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure)
- [内核类型字段查询](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/dbgeng/nf-dbgeng-idebugsymbols3-getfieldtypeandoffset)与[符号搜索路径](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/symbol-path)

## 构建与验证

在项目根目录运行。`native:build` 会先恢复并校验依赖，无需单独下载 DLL。

```powershell
npm run native:build
npm run test:native
```

[恢复脚本](../scripts/restore-dbgeng.ps1) 将固定版本的微软 NuGet 包保存在 `.native-cache`，核对 SHA-256 后解包。[构建脚本](../scripts/build-native.ps1) 使用 MSBuild 的 Release x64 配置，把运行时、清单和许可复制到 `resources/native`。这些输出不会提交到 Git。

[原生检查](../scripts/smoke-native.mjs)以合成转储验证完整、缺页、冲突、无归属和损坏等情况。另有[公开符号验证](../scripts/test-symbols.mjs)，用法见[验证记录](../docs/verification.md)。
