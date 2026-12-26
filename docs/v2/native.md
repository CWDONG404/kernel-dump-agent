# V2 原生调试会话

[完整 TypeScript 协议](../../src/shared/v2/native.ts)定义全部请求、成功数据和失败响应。[宿主桥](../../src/main/v2/bridge.ts)负责进程租约、超时、取消、标识检查和关闭后的重开。原版 V1 仍以无参数启动，V2 必须显式传入 `--v2`。两个入口的数据格式和网络权限各自独立。

## 调用约定

一个 `dump-engine.exe --v2` 进程持有一份 x64 内核转储和一个 DbgEng 会话，按顺序处理 UTF-8 JSONL。客户端应当收到当前请求的回复后再发送下一个请求。标准输出只写响应。传入的所有值均为字符串，地址、寄存器值、参数和 64 位 ID 也以十六进制字符串返回。涉及个人目录或私有驱动的响应应仅在本地可见。

下面的请求仅说明格式。调用方应从文件选择器取得路径，并从前一步结果取得实际模块和线程 ID。

```jsonl
{"id":"1","op":"open","dumpPath":"D:\\Cases\\sample.dmp","symbolPath":""}
{"id":"2","op":"modules","offset":"0","limit":"256"}
{"id":"3","op":"fault"}
{"id":"4","op":"stack","threadId":"exception","limit":"64"}
{"id":"5","op":"reload","moduleId":"m0","symbolPath":"D:\\Symbols\\Public;D:\\Symbols\\Private"}
{"id":"6","op":"lookup","moduleId":"m0","kind":"field","name":"_IRP","field":"Tail.Overlay.CurrentStackLocation"}
{"id":"7","op":"threads","limit":"128"}
{"id":"8","op":"close"}
```

| 操作 | 查询范围 | 结果边界 |
| --- | --- | --- |
| `open` | 显式指定 `dumpPath` 和 `symbolPath`，无目录传空字符串 | 检查 PAGEDU64 文件头、处理器、目标类型和停止码。失败时结束进程 |
| `modules` | `offset` 从 0 开始，`limit` 默认 256、上限 1024。可单独给 `moduleId` 查询一项 | 加载和卸载模块按引擎索引分页。不可读条目列在 `missing`。未读取的下一页不能当成不存在 |
| `reload` | 一个已观测的加载模块 ID。省略 `symbolPath` 沿用当前目录，传空字符串清空授权目录 | 返回重新核验的模块信息和路径。刷新线程列表，旧线程 ID 失效 |
| `lookup` | `export` 查询具名 PE 导出，`symbol` 查模块内名称，`type` 查类型长度，`field` 查成员偏移和大小 | 查询失败不能证明目标从未存在。转发导出的 RVA 指向转发记录，不作为函数地址 |
| `fault` | 解析有明确故障地址参数的停止码，包括 0x7E、0x1000007E、0x3B、0x1E、0xA、0xD1、0x50 | 模块范围为左闭右开。重叠、数据缺失或列表不完整时不提名地址所有者 |
| `power` | 仅限 0x9F/3 与 0x9F/4 | 两种子类型的参数语义不同。缺少已核验内核 PDB 时只保留参数事实 |
| `threads` | `limit` 默认 128、上限 512。活动进程最多 4096，线程最多 16384 | 分别报告进程链、已知线程子集、仅当前线程或不可用。缺页或断链会明确标为不完整 |
| `stack` | `threadId` 可取 `current`、`exception` 或本会话给出的 ID。`limit` 默认 64、上限 256 | 多取一帧检测超限。仅有栈顶、缺页、上下文冲突或超限时保留可用证据和限制 |
| `close` | 结束会话、释放 COM 接口与只读句柄、回复后退出 | 标准输入 EOF 也释放会话。新样本或取消后需新建工作进程 |

## 如何判断证据能否复用

- `ok=false` 时 `data` 为空，只保留失败原因和可用的引擎输出。不能把这种返回解释成“没有问题”。
- `ok=true, complete=false` 时部分证据可用。例子包括错误符号、IRP 活动层已核验但 PDO 缺页、保存的 RIP 与停止码冲突、只能取得一个栈帧。
- `complete=true` 只描述本次查询范围。跨页还要检查 `nextOffset`，跨事件历史需要其他样本和复现实验。栈展开成功也无法保证先前的每一帧都保留下来。
- `data` 保存 API 返回的结构化观察，`output` 仅表示 DbgEng 输出回调原文。直接查询 API 时原文可以为空。保存调查记录时同时保留请求参数、时间、样本版本、响应和结果边界，避免仅记录摘要。
- 请求每行最多 64 KiB，回调文本每次最多保留 256 Ki 个 UTF-16 代码单元。超限时报告收到和保留长度，设置 `complete=false`。宿主另有限制，遇到协议帧过大、损坏或请求 ID 不符时丢弃整帧并停用进程。
- 引擎内部看门狗对打开样本设置 180 秒上限，对其他操作设置 90 秒上限。宿主可选择更短的时限。取消和硬超时以终止子进程为准，不能让晚到的响应继续污染下一轮调查。重新打开需要验证原文件、符号目录和身份，再按需重新加载并重新枚举。

## 符号与本机数据边界

`symbolPath` 接受至多 32 个现存的本机固定磁盘目录，以分号分隔。拒绝盘根、UNC、映射盘、重解析点、占位文件、URL 和符号服务语法。路径为空时使用隔离的禁用路径。引擎清除进程内继承的调试器路径，限制工作目录与 DLL 搜索，启用安全模式、禁用网络路径、遥测、任意执行、Shell、托管调试和缺页映像补映射。没有通用命令、原始地址读取、运行脚本或扩展的协议入口。

这些限制约束调试器及请求接口。它们不能替代操作系统级断网、文件访问策略或原生解析器隔离。宿主仍需只传用户信任的目录，确保运行库目录不受其他用户写入，并把转储、PE、PDB 及回调原文都当作不可信输入。默认不应将调试输出和文件路径直接发送到模型。V2 原生进程没有下载接口。

按以下步骤复核符号。

1. 读取模块基址、长度、时间标记与校验值。卸载条目仅供参考。PE 的时间标记不一定是可读的构建日期。
2. 优先从转储页读取 CodeView RSDS。若头部或调试目录缺页，可从授权目录取得匹配的 PE，检查 AMD64 格式、时间标记、映像长度、可用的校验值及 RSDS 冲突。系统版本和文件名本身均不足以证明身份。`versionFrom` 表明文件版本来自转储、授权 PE 还是引擎。`namedExports` 是可读导出表声明的具名数量。
3. 本机查找支持平铺文件和 `根目录\文件名\存储键\文件名`。PE 键使用 8 位十六进制时间标记拼接十六进制映像长度。PDB 键使用不带连接符的 32 位 GUID 拼接十六进制 Age。若小转储没有保留 CodeView，单独提供一个同名 PDB 通常不够。可补充与转储记录同名的可信 PE。`ntoskrnl.exe` 和 `ntkrnlmp.exe` 有时对应同一构建，元数据可以核对别名，但 DbgEng 在本地目录模式下可能仍要求与记录同名的映像。
4. 分开记录 `pdbGuid/pdbAge`、`candidatePdb*`、`pdbPath/actualPdb*`。前两者分别是期望值与本机候选，最后一组才来自已加载文件。只读取 MSF 7 格式的身份流头，按 GUID、信息流 Age 和 DBI Age 核验，并与 DbgHelp 能取得的索引交叉检查。信息流 Age 可大于 PE 的 Age，非零 DBI Age 必须等于 PE 的 Age。没有有效 DBI Age 时保守要求信息流 Age 相等。
5. 只有引擎实际装载、实际路径属于授权目录、身份匹配且无冲突时才报告 `matched`。类型、源码行、全局符号和公共符号分别报告。`hasPublics` 不能证明文件一定来自微软。`source` 只指出本机命中根目录，下载来源由宿主记录。仅有 PE 具名导出时可以查询 `lookup.export`，但不据此伪称已有类型。
6. 本机存在候选 PDB 而引擎未能加载时，查看 `reason` 和 `output`。不兼容的 DIA 运行库、损坏的文件、同名 PE 缺失或符号版本不符均可能导致失败。不要从任意开发环境复制 DLL。仅在完整、获准分发并与引擎匹配的运行库组合上承诺类型能力。

## 现场检查的适用范围

0x7E 和 0x1000007E 交叉检查异常记录、停止码和保存的 x64 上下文。0x3B 从第三个参数读取上下文。异常栈使用 `GetContextStackTraceEx` 并检查返回栈顶。其他线程根据匹配内核的类型信息枚举活动进程和线程链，验证前后链接、线程对象类型及所属进程。切换隐式线程之前保存原线程，另核对目标栈范围和指令地址，完成后恢复并回读。若无法恢复，工作进程退出。小转储即使保留线程对象，也可能没有保存可展开的内核栈。

0x9F/3 分开输出 `layers` 与 `devices`。前者从受阻 IRP 的当前槽开始核对主次请求、设备和驱动对象，后者从 PDO 沿附加设备链读取。只有 `DriverStart` 等于唯一已加载模块基址才报告模块。请求关联线程和当前设备层都不能单独证明故障责任。0x9F/4 的第三个参数是持有 PnP 锁的线程，字段名 `blockedThread` 沿用协议，第四个参数是 PnP 分诊结构，不按 IRP 解读。返回的工作队列指针仅表明相应字段可读，未遍历队列内容。

## 按需追加操作

初查只查询基础现场。调查动作 `powerDetails` 和 `faultDetails` 各消耗一次工具额度，宿主分别发送以下独立请求。实际使用时按样本类型选择其中一条。

```jsonl
{"id":"9","op":"power","detail":"operation"}
{"id":"10","op":"fault","detail":"operation"}
```

这两条请求都拒绝用户输入的地址、线程号、槽位或调试命令。响应包括基础现场，增量字段位于 `data` 内。宿主复核请求身份后更新当前依据，保留原始请求、每次响应和前一条记录的编号。重开时，自动恢复已匹配的所需符号另记证据。改变符号环境后，已执行的细查会在前提仍成立时重新取证。

- 0x9F/3 从已验证的 IRP 槽读取完整的主、次请求码与目标。仅当主功能是电源请求，次功能是设置或查询电源时，才将联合体解释为 `Parameters.Power`。设备状态 1 到 4 对应 D0 到 D3，系统状态 1 到 6 对应 S0 到 S5。查询、请求设置和实际进入该状态是不同事件。回调地址独立核对模块范围，可能与该设备的驱动不同。指针和控制位无法证明回调已经触发、请求已转交或某一层负责超时。
- 0x9F/3 的请求关联线程和 0x9F/4 的 PnP 持锁线程按各自的对象地址读取。只有核验调度状态为等待态 5 才解释等待原因码。这些信息不能确定等待对象或持续时间。线程枚举也可能补齐同一对象的状态，引用指向实际覆盖该线程的记录页。
- 0x7E 与 0x1000007E 只处理异常码为 `0xC0000005` 且记录与停止参数一致、访问类型已知的现场。宿主在保存的 RIP 冲突时拒绝细查。指令和访问目标分别核对模块范围。低 64 KiB 非零地址仅标为 `low`。只在内核地址尝试读取目标处一个字节，响应中没有该字节内容。`targetPage=captured` 仅表示本次读取成功，不能证明整页已保存或异常发生时具有读写权限。`unavailable` 与未检查的 `not_checked` 分开记录。
- 模型仅接收结构化状态、样本内线程别名、模块别名、覆盖情况和证据编号等获准字段。回调与访问目标的原始指针、线程对象地址和人工阶段原文留在本地。跨样本的目标状态不同会阻止用交接标注互相证明或反驳，目标相同也不能证明同一等待条件。

## 构建与回归

```powershell
npm.cmd run native:build
npm.cmd run test:native
node.exe scripts/v2-native-smoke.mjs
```

默认回归仅使用项目的合成转储和由本机 MSVC 构建的无入口测试 PE/PDB。测试只读取该 PE 的数据，不执行、不注册驱动。覆盖分页、截断、故障地址冲突、缺页、协议拒绝、关闭、硬取消、重开、错误 PDB 与补充正确 PDB、独立导出和字段查询。测试还构造保留 RSDS 的转储页，验证无需本机 PE 即可使用正确 PDB。

如已在本机准备 10.0.22621.382 的微软公开 PE 和 PDB，可执行 `node.exe scripts/v2-native-smoke.mjs --public-cache`。该选项只读 `.tmp/v2-public-22621`，或回退到旧版合成测试的 `.tmp/public-check/cache`，本身不联网。额外核对 0x9F/3 和 0x9F/4、线程链、无效槽、错误映像与信息流 Age 5、DBI Age 1 的真实差异。`--archive` 使用解包桌面应用下的引擎。`--no-dia` 用于单独检查运行库缺失时有明确退化提示，不能代替完整能力验收。

`node.exe scripts/v2-operations.mjs` 通过真实进程、采集器、调查策略和监听 `127.0.0.1` 的临时 HTTP 服务核对 0x7E 追加调查与匿名投影。加 `--public-cache` 可验证 0x9F/3 同路径 D3 与 D0 的判断变化，以及 0x9F/4 等待态和运行态的差异。服务只按当前返回的选项目录选择动作，不接收外部模型或密钥。固定批次与逐样本策略的请求数差异取决于测试选项规则，不能外推为实际模型优劣。

这些测试不含企业文件、主机内存和真实蓝屏。它们无法证明任意 Windows 版本、任意压缩形式或真实复杂现场均可顺利展开，也不构成根因准确率测试。

## 核对依据

- 微软的 [I/O 栈位置](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/wdm/ns-wdm-_io_stack_location)、[电源设置请求](https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/irp-mn-set-power)、[设备电源状态](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/wdm/ne-wdm-_device_power_state)和[线程调度状态](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.threadstate)用于核对追加字段的解释范围。

- 微软文档解释了 [0x9F 各子类型参数](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x9f--driver-power-state-failure)、[0x7E 异常记录与上下文](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/bug-check-0x7e--system-thread-exception-not-handled)和[隐式线程与进程的差别](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/controlling-threads-and-processes)。
- [PE 格式](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format)、[符号选项](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/symbol-options)、[安全模式的范围](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/features-of-secure-mode)和 [Microsoft PDB 中的验证逻辑](https://github.com/microsoft/microsoft-pdb/blob/805655a28bd8198004be2ac27e6e0290121a5e89/PDB/dbi/pdb.cpp#L848-L884)说明身份与加载限制。
- [Rizin 转储结构定义](https://github.com/rizinorg/rizin/blob/dev/librz/bin/format/dmp/dmp_specs.h)用于核对 x64 文件头字段位置。内核结构偏移由 DbgEng 在目标 PDB 上动态查询。
