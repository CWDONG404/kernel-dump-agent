# V2 公共符号与本机核验

## 两个样本使用同一个构建目录

在 A 的符号环境中选择目录。切到 B，展开「从同案样本复用目录」，逐项确认来源、目标和完整路径。确认后该目录在 B 排到首位，B 单独重载。A 的实际匹配结果不会复制给 B。两个样本分别保留读取权限，以后移除其中一项不影响另一项。需要彻底撤回目录时请核对每个已授权样本。

此入口只接受同案已有的本机目录索引，排除自动生成的公共缓存、已撤权的历史环境、教学回放和内置演练。批准前后均核对样本、两边的代次和实际选项。`root-consent` 仅表示批准，`paths` 和后续模块记录用于核实是否生效。公共映像和 PDB 操作另行预览，标题中的样本及代次只在本机显示，未拼入网络标识。

## 如何读结果

先看模块需要的 PDB，再看调试器实际使用了哪个文件，最后检查这份文件是否具备当前调查要用的类型、行号或全局符号。三个问题的答案可能不同。

| 记录 | 可以说明什么 | 还不能说明什么 |
| --- | --- | --- |
| `expectedFrom`、`pdbName`、`pdbGuid`、`pdbAge` | 目标映像需要哪个版本，标识来自转储、映像还是引擎 | 本机一定存在这份文件 |
| `resolved` | 根据内核时间标记和映像大小，在微软公共映像上读到了候选 RSDS | 转储原始内核已经得到唯一确认 |
| `downloaded`、`cached` | 此次下载或从本机缓存读取的文件标识通过检查 | 调试器已采用它，或缓存最初来自微软 |
| `pdbPath`、`actualPdbGuid`、`actualPdbAge` 和 `matched` | 原生会话核对了实际载入文件与预期身份 | 该文件一定含有私有类型、源文件或行号 |
| `hasTypes`、`hasLines` 等 | 此文件具备哪些数据类别 | 某个具体类型一定存在，或对象所在内存已保存在转储中 |

引擎的 `not_attempted` 与 `deferred` 表示尚未完成加载。只有实际查询后才区分未找到、版本不符、仅导出符号、未核验或执行错误。补充文件后，重新加载目标并复查类型查询结果。不得使用忽略版本不匹配的方式强行得到成功状态。

## 三项独立的联网操作

[主进程服务](../../src/main/v2/symbol-source/index.ts) 将联网获取与原生调试会话分开。调用方必须从当前完整模块快照生成预览，用户批准后只执行同一案件、同一版本、同一字段的操作。取消当前操作不会撤销此前已经发出的请求，也不会清除已核验的文件。

| 操作 | 微软公共符号服务会收到的目标信息 | 本机处理 |
| --- | --- | --- |
| `resolvePublicKernelImage` | 内核文件名、PE 时间标记和 `SizeOfImage` | 仅当缺少预期 PDB 标识时查询。只解析文件头、调试目录和 CodeView 三段，最多接受 13 KiB 元数据，不保存 PE。服务器忽略 Range 时拒收整份映像 |
| `fetchPublicSymbols` | 每个获准 PDB 的文件名、GUID 和十六进制 Age | 逐个核对，命中有效缓存时跳过网络。上限为每份 128 MiB |
| `fetchPublicKernelImage` | 同一内核文件名、PE 时间标记和 `SizeOfImage` | 某些小转储缺少 RSDS，DbgEng 还需要同名 PE。单独批准后才缓存完整映像，单文件上限 128 MiB。只供离线调试器作为数据读取，服务不会执行、注册或作为 DLL 装载该文件 |

内核直接带有可信 CodeView 时可以只取 PDB。缺少它时，元数据查询只提供候选标识。用户可以在查询后停下、用本机文件补充，或继续分别批准 PDB 和完整映像。查询时间标记是 PE 头字段，可复现构建中未必表示真实编译时间。

[请求规划器](../../src/main/v2/symbol-source/requests.ts) 只从当前已加载模块读取预期身份。核验内核位于索引 0，排除同名冲突、重复索引及已经匹配的项目。只有 `expectedFrom = dump` 的预期 PDB 可直接进入外发预览。另一路候选来自上述单独授权的微软内核元数据。绝不从手工 PDB、私有映像、日志、实际命中路径或聊天文本提取外发目标。

- `nt`、`ntoskrnl`、`ntoskrnl.exe` 对应 `ntoskrnl.exe` 和 `ntkrnlmp.pdb`。转储明确记录 `ntkrnlmp.exe` 时保留这个映像文件名。
- 仅额外接受 `fltmgr`、`ndis`、`ntfs`、`storport`、`tcpip`、`wdf01000` 的同名 `.sys` 与 `.pdb` 组合。它们没有 PE 下载入口。
- 文件名和标识可被不可信转储伪造。白名单无法证明发布者或该标识一定是公开信息。来源可疑、涉及内部构建或无法接受暴露版本时，应保持离线。
- 此服务不上传转储或本机文件。请求会暴露 IP、访问时间、所需构建等元数据。模型授权、微软符号请求授权、调试运行库安装许可相互独立。

[网络层](../../src/main/v2/symbol-source/network.ts) 只构造指向 [Microsoft 公共符号服务](https://learn.microsoft.com/en-us/windows-hardware/drivers/debugger/microsoft-public-symbols) 的 HTTPS GET，验证 TLS 证书，最多跟随一次严格限定格式的微软 Blob 只读签名地址，不接受任意 Azure 域、端口、HTTP 或自定义请求头。默认单项超时 45 秒，可调至 60 秒。原始异常和签名地址不会写入结果。未支持的重定向、压缩文件、非精确分段、版本变动及截断均停止该项。未找到未压缩文件不能推导微软从未发布过对应符号。

## 身份与缓存

[缓存层](../../src/main/v2/symbol-source/cache.ts) 要求受控、本机、非共享的独立目录。逐级检查路径、目录链接和硬链接，独占创建临时文件，核对标识后排他发布，重新打开核验。已有同名但无效的文件保持原样。目录需支持硬链接，推荐本机 NTFS。目录检查不能抵御已控制同一账户、可并发替换文件的进程。不要把公共缓存与私有符号根目录混用。

| 种类 | 相对路径 |
| --- | --- |
| PDB | `<pdb>/<GUID去连字符大写><Age十六进制>/<pdb>` |
| 内核映像 | `<映像原文件名>/<时间标记八位大写十六进制><映像大小十六进制>/<映像原文件名>` |

[MSF 7.0 读入器](../../src/main/v2/symbol-source/identity.ts) 会检查目录、页号、长度和流头。GUID 必须相等，信息流 Age 不能小于 PE Age，非零 DBI Age 必须等于 PE Age。DBI 缺失或 Age 为零时，当前实现保守要求信息流 Age 本身相等。这比微软参考实现更严格，边缘样本可能需要人工核对。离线 `verifyPdb` 只接受明确选择的普通本机文件，最大 1 GiB。身份匹配不会区分同键的公共与私有 PDB。[Microsoft PDB 参考实现](https://github.com/microsoft/microsoft-pdb/blob/805655a28bd8198004be2ac27e6e0290121a5e89/PDB/dbi/pdb.cpp#L848-L884) 和 [SymStore 文档](https://learn.microsoft.com/en-us/windows/win32/debug/using-symstore) 说明了这两个边界。

[内核映像检查](../../src/main/v2/symbol-source/kernel-image.ts) 要求 x64、PE32+、Native 子系统、节表范围合法、时间标记和映像大小一致、唯一 RSDS。完整文件另需校验下载长度、对应 PDB 名称和 GUID、Age，以及整份 PE 的 CheckSum。普通校验和用于识别文件损坏，无法提供发布者签名保证。格式依据见 [PE 规范](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format)、[MSF 目录](https://llvm.org/docs/PDB/MsfFile.html) 和 [PDB 信息流](https://llvm.org/docs/PDB/PdbStream.html)。

## 验证边界

执行 `node --import tsx --test tests/v2-symbol-source.test.ts` 可用合成 MSF、PE、模拟响应和隔离临时目录运行测试，不访问网络。环境禁止创建目录联接时测试会显示诊断并改用同名非目录项，真实联接检查需在允许创建联接的测试环境另跑。

另行授权的公开构建核验得到以下结果。它们不代表真实蓝屏归因准确率，也不能保证其他系统版本一定可下载。

- [微软 PerfView 的 17763.1397 公开构建](https://github.com/microsoft/perfview/blob/60db56b23ebf8995fcd202012c5ff070f1fb52ef/src/TraceEvent/TraceEvent.Tests/inputs/netcore.3.1.x64.twocontainers.baseline.txt#L38-L40) 对应 PE Age 为 1，官方 PDB 信息流 Age 为 2，DBI Age 为 1。核验和缓存重读均通过。
- [仓库自有的 22621.382 合成用例](../../scripts/fixture-dump.mjs) 获得 8,341 字节元数据、12,619,776 字节 PDB 和 11,986,256 字节同名内核 PE。离线原生会话核实 GUID 与 Age，使用类型数据定位了合成电源请求的活动层。报错、无 DIA 运行库和无缓存时应分别保留其实际限制。
- 公开测试缓存、转储及微软二进制不得作为测试数据提交。有关调试运行库的安装、许可来源与依赖对照见[专业增强说明](enhancement.md)。
