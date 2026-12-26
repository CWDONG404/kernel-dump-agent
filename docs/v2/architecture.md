# V2 调查工作台架构

**案件是持久化单位，样本是调试会话单位，提问是调查预算单位。** 打开历史案件只需解开已保存的记录。需要新证据时，工作台才尝试重开原件。模型可选，本地初查、判断版本和报告都能独立于模型运行。

本页对应 Windows x64 桌面端。第一次安装开发依赖请先看[贡献指南](contributing.md)。阅读源码时从 [electron.vite.config.ts](../../electron.vite.config.ts) 的三个入口开始。仓库还保留 V1 的 `src/main/index.ts`、旧渲染器和原生命令入口，旧版窗口验收使用[独立配置](../../electron.legacy.config.ts)。

## 1. 从一个问题跟到一条证据

以已经完成初查的三份转储为例。用户选择 A / B，提问「请检查这两份转储的访问目标」。以下路径假设选择本地调查，并且至少一份样本满足追加核验条件。

1. [Chat.tsx](../../src/renderer/v2/Chat.tsx) 把目标、`scope: 'AB'` 和模式交给 `window.kda.send`。主进程的 `Workspace.request` 验证请求，`Investigator.ask` 核对两份样本及其初查判断。
2. [reasoning.ts](../../src/main/v2/reasoning.ts) 的 `intent`、`options`、`nextLocal` 检查现有记录。此类有明确终点的问题只追加适用的 `faultDetails`，已取得足够记录时可以不运行工具。
3. [Collector.run](../../src/main/v2/collector.ts) 复核动作和对象，按需连接 A 或 B 的工作进程。`toQuery` 把 `faultDetails` 映射为 `fault` 的 `operation` 细项。不能直接把用户文字交给调试器。
4. `Collector.record` 把请求描述和回复交给 `Journal.add` 编号。`assign` 校验目标、操作与已知现场是否一致。通过后，`sample.fault.ref` 指向新记录。失败也会留痕，旧引用可继续查阅。
5. `revise` 依据全案现有样本重新计算当前判断。`interpret` 只回答本轮所选范围，`Turn` 记录工具步骤、引用、停止原因及起止版本。全案重算可能更新含 C 的样本对，但不会因此向 C 发起调试动作，也不会把 C 加入 A / B 的模型事实投影。
6. 用户点击 `E…` 时，预加载桥传入案件 ID 和证据编号，主进程按需读取原文。若证据不足，界面仍可显示缺口、未采用的尝试以及可复核的历史版本。

这个例子的结果取决于转储实际保存的异常记录、上下文和内存页。读到目标位置的一个字节，只能说明调试器在该快照上读到了数据。对象归属、写入历史和崩溃责任都需要其他证据。

## 2. 进程、数据流与权限

```mermaid
flowchart TD
    UI["React 界面"] <--> P["预加载桥 window.kda"]
    P <-->|"受限 IPC 与案件快照"| W["主进程 Workspace"]
    W --> I["Investigator 追问与预算"]
    W --> C["Collector 初查与补查"]
    I --> C
    C --> B["EnginePool"]
    B <-->|"JSONL"| N["每份样本的 dump-engine.exe --v2"]
    N --> D["本机 DbgEng 与转储"]
    W --> F["路径核验进程 --verify-local"]
    C --> J["Journal 证据与当前视图"]
    I --> J
    J --> V["Vault 案件库"]
    I -->|"授权后的字段投影"| M["ModelGateway"]
    W -->|"独立授权"| S["公共符号与可选调试组件"]
```

| 入口 | 责任与限制 |
| --- | --- |
| [渲染器 main.tsx](../../src/renderer/v2/main.tsx) | 渲染当前快照，维护选中项、面板和对话框。`Overview`、`Evidence`、`Graph`、`Chat` 等读取同一案件。进度快照可能包含真实路径、名称和用户文本，必须当作本地敏感数据处理。 |
| [预加载 index.ts](../../src/preload/v2/index.ts) 和 [desktop.ts](../../src/shared/v2/desktop.ts) | `contextBridge` 只暴露 `Desktop` 接口。拖放通过 `webUtils.getPathForFile` 取得路径。界面没有通用文件、进程或任意 IPC 接口。 |
| [主进程 index.ts](../../src/main/v2/index.ts) | `main` 建立 Vault、模型网关、路径核验和窗口。`guard` 核对调用窗口、主框架与页面来源。窗口开启上下文隔离和渲染沙箱，关闭 Node 集成，限制导航、下载及网络访问。开发版另允许本机开发服务器。 |
| [workspace.ts](../../src/main/v2/workspace.ts) | `requestShape` 以严格 Zod 对象复核业务输入。`busy` 同一时间只接受一个长任务，维护 `AbortController`、进度、错误和保存。授权答复、取消与撤销可以在任务等待期间送达。`Host` 承担文件选择、导出、打开许可、增强安装和运行时复核。 |

`kda:snapshot` 取初始状态，`kda:state` 推送完整 `Snapshot`。同阶段的数值进度会节流。`kda:request` 是业务请求入口，`kda:drop` 单独处理拖放。`kda:raw` 和 `kda:report` 再核实当前案件，`kda:settings` 只返回对外设置和密钥状态。`kda:window` 只处理窗口操作。新增 IPC 需要同时核对类型、预加载实现、主进程处理和打包检查。

渲染器的网络限制无法约束主进程的模型请求、公共符号访问或组件下载。三条通路分别授权。原生调试器使用受限的本地目录和固定操作集合，运行在独立进程中，仍依赖 Windows 当前用户权限和受信任的安装。

## 3. 案件、样本和会话

### 三种材料

| 类型 | 建立方式 | 能验证什么 |
| --- | --- | --- |
| 合成回放 | [replay.ts](../../src/main/v2/replay.ts) 的 `createExercise`、`exerciseRead`、`exerciseWait` | 在没有 DbgEng 的情况下重放相似、反例、缺失分支。`wait` 是这组材料附带的事件，不代表真实转储可自动还原队列交接。 |
| 实读演练 | [lab.ts](../../src/main/v2/lab.ts) 的 `createLab`、`verifyLab` 和 `Workspace.startLab` | 使用程序生成的虚构转储，经过真实工作进程与采集器。需要可用的持久化案件库。演练禁止混入其他转储、重关联或引入外部符号。 |
| 本机案件 | `Workspace.importFiles` 和 [files.ts](../../src/main/v2/files.ts) 的 `inspect` | 一次选择或追加到最多三份 `.dmp`。先核对整批文件头再入案，之后逐份打开。某个文件头合格仍可能在 DbgEng 阶段失败。 |

`Journal.add` 产生案内证据编号，`addSample` 分配 A、B、C 并清除旧的模型授权。`Scope` 用于单样本或全案记录。`AskScope` 另允许 AB、AC、BC。`askTargets('all')` 给出可能的编号，`inScope` 再与实际样本取交集。缺一份的双选会被拒绝。查看[案件类型定义](../../src/shared/v2/case.ts)时应区分以下标识。

| 标识 | 有效范围 |
| --- | --- |
| `CaseFile.id`、`E001` 等 | 两者合在一起定位原文。不同案件可以都有 `E001`。`Judgment.version` 是本案判断版本，新增一条证据未必新增一个版本。 |
| `Sample.epoch` | 当前样本的一代采集视图。重新初查或成功切换符号环境会推进代次。另一个样本的同一代号没有比较意义。 |
| `Engine.instance` | 本次原生进程的随机标识。同一代视图可以跨越多个进程。`Evidence.instance` 记录产生该观察的实例。 |
| `m…`、`t…` | 模块编号属于本样本的映像清单。普通线程编号还要核对实例、`threadGeneration` 与对象地址。跨转储禁止依靠相同序号和地址认定同一对象。 |

### 一次原生读取

1. 桌面端从已核验的基础目录启动 `localWorker`。`--verify-local` 只处理路径及目标类型，按序返回核验结果。`localTarget` 拒绝不适用的路径。`inspect` 检查 `PAGEDU64` 和 AMD64 机器类型，不接收 `MDMP`、32 位或 ARM64 文件。
2. [bridge.ts](../../src/main/v2/bridge.ts) 的 `EnginePool.open` 先检查原件标记。只有样本编号、路径、文件标记、符号目录顺序和代次均一致，且旧进程仍可用时才复用。否则复核运行时并启动 `dump-engine.exe --v2`。切换案件、返回首页、取消或退出都会关闭相应调试会话。
3. [session.cpp](../../native/v2/session.cpp) 的 `Serve` 和 `Session::Dispatch` 接收固定操作。`Session::Open` 再验证文件头，创建 DbgEng 接口，设置并回读离线选项，使用 `OpenDumpFileWide`、`WaitForEvent`、`ReadBugCheckData` 取得现场。仅接受引擎识别的 x64 kernel small、kernel、full、active 类及有效停止码。支持类别不保证所有现场都能展开。
4. 每个 `Engine` 同时只有一个请求。标准输入输出传输 UTF-8 JSONL，响应按 ID、操作名和 [native.ts](../../src/shared/v2/native.ts) 对应的数据形状校验。单帧上限 8 MiB，打开默认 120 秒，其他动作默认 45 秒，空闲 240 秒后释放。超时、取消、无效帧或错序回复终止实例，后续操作重新连接。
5. `Collector.initial` 依停止参数选择电源现场、当前栈、异常上下文、关联线程栈和故障位置等检查。模块放在栈采集后分页读取，便于看到延迟加载的结果。每页 256 项，最多 256 页。缺项、总数或边界异常会降低覆盖度或拒绝合并。通过 `finishBaseline` 记录初查缺口，逐样本保存，再生成全案判断。
6. 初查后才逐份核对完整 SHA-256。`stamp` 由文件系统身份、大小和时间信息组成，可用于快速发现变化。它不等于完整内容指纹。`fingerprint` 可补算中断的哈希。文件移动时，`relink` 要求已有完整指纹、长度相符并重新核对内容，成功后关闭旧绑定。缺少指纹时需新建案件。

### 会话重开与失败

`Collector.connect` 比对停止码、四个参数、系统构建、已加载与已卸载模块数和转储类别。冲突会产生失败记录并关闭实例。重开保留原始打开记录，另记 `reopen`。`detachThreads` 让旧线程号、分页游标及其相关查询失效。只有重新枚举后才能按新线程号点查，不能把新实例的 `t0` 接到旧实例的最后一页。`restoreSymbol` 按本次查询需要复核先前已匹配的模块，维护动作独立留证。若栈展开后无法恢复调试上下文，采集器关闭该实例。

重开历史时，`Journal.recover` 将未完成的 `opening` 标为已取消，将 `sending` 改为状态未知。检测到这些中断时会清除旧授权并提示，绝不自动重发。失败与取消的动作不会一直占用去重键。进程崩溃前尚未保存的界面草稿和部分步骤不保证恢复。

## 4. 从观察到判断

[Journal](../../src/main/v2/journal.ts) 同时管理两份内容。`file.evidence` 存元数据，含来源、归属、操作、覆盖、时间、字节数和 SHA-256。`pending` 暂存待写入的原文。原生观察通常保存命令描述和结构化回复，包含工作进程返回的输出。这里的原文并不代表完整转储、全部内存或一段可任意执行的 WinDbg 终端记录。

| 覆盖 | 使用方式 |
| --- | --- |
| `complete` | 本次请求在规定范围内完成。仍需结合线程枚举范围、符号状态、栈截断等具体字段解释。 |
| `partial` | 已取得部分观察，可引用并保留缺口。不能把未捕获的对象写成不存在。 |
| `absent` | 本次没有可用记录。合成回放中已知缺失的 `wait` 可去重，但不计入有效新增。 |
| `failed`、`cancelled` | 记录失败或中断原因，不用失败结果替换原先成功的记录。之后允许重试。 |

`actionKey` 在同一样本的当前视图内区分动作参数。自动调查可复用已有观察，手动工具会要求重新读取。`replaces` 表示同类记录被后续观察更新，旧条目仍可展开。可用的 `partial` 也可能成为当前观察。`ready` 只描述基础检查覆盖，不能据此宣称已找到根因。

[judgment.ts](../../src/main/v2/judgment.ts) 的 `describeSample` 产生现场、候选角色、支持与反对依据、缺口和下一步。`compare` 在样本对之间区别重复、相似、建议合查、建议分查和未知。重复要求两份完整哈希的记录、摘要和字节数都相符。仅见同名模块、同一停止码或类似栈，不足以认定同一根因。`revise` 只在判断、引用或明确记录的变化需要保留时新增版本。`evidenceCount` 标出该版本形成时的记录边界，[compareRevisions](../../src/shared/v2/revisions.ts) 对旧版本缺失边界时不按时间猜测。

人工补证和复测均单独编号。`Workspace.manual` 允许保存观察原文。若用户还标注电源请求的交接方向，必须绑定该样本的请求、模块、栈层与阶段。[handoff.ts](../../src/shared/v2/handoff.ts) 复核绑定，`withdrawHandoff` 通过新增记录撤回方向，原始观察保留。`trial` 区分到达目标未复现、复现、未到达与结果缺失。后两者不能计作通过，单次未复现不能证明已修复。

## 5. 符号和现场为什么要一起重建

[SymbolManagement](../../src/main/v2/symbol-management.ts) 负责目录、候选 PDB 和公共来源。[Session::Inspect](../../native/v2/modules.cpp) 检查引擎所见的模块与符号。排查时分清三个问题。

1. **想找哪个 PDB？** 先看已加载模块对应的预期 CodeView 文件名、GUID 和 Age。`includePdb` 用 [verifyPdb](../../src/main/v2/symbol-source/identity.ts) 做离线身份检查。选择文件成功后加入搜索范围的是其父目录。目录权限按样本分开，每份最多 20 个私有目录。同案复用要再次确认来源和目标。
2. **是否允许获取？** `SymbolManagement.public` 要求模块清单完整。[planModuleSymbols](../../src/main/v2/symbol-source/requests.ts) 生成有限的公共查询。按需分别确认公开内核映像标识查询、PDB 下载和完整内核映像，授权与实际结果各自留证。批准、缓存命中、发出请求和下载成功是不同的事件。联网标识仍可能暴露系统构建。下载由主进程处理，工作进程只读本机路径。当前没有任意企业符号服务器的通用代理。
3. **引擎最后用了什么？** `loadedPdb` 复核本代重载、实际 GUID、Age 及路径，区别选中文件、其他路径的匹配文件和未确认。尚未尝试、延迟、仅导出、身份不足和不匹配须分别保留。匹配 PDB 也未必含所需类型或私有字段。

`Collector.resymbol` 在临时样本视图与单独的 Journal 中调用 `rebuildSymbols`。新进程复核停止参数、模块清单、映像身份与关键依赖，再重新读取适用的现场及部分历史查询。[reloadDependencies](../../src/main/v2/reload-dependencies.ts) 限制需要恢复的依赖数量，不会遍历和重放所有历史查询。成功后整体切换。失败时保留原视图，尝试过的记录改记为 `symbol-attempt-*`，另附 `symbol-rollback`，不能替换已采纳的证据。

**撤回读取权限立即生效。** 移除目录或关闭公共缓存时先关闭相关进程、缩减授权并保存 `symbolSnapshot`。即使重建失败，撤销也不会回滚。旧现场只供核对，涉及该样本的调查需先按剩余范围重新加载。详见[公共符号](symbols.md)、[指定 PDB](pdb-selection.md)和[重载依赖](reload-dependencies.md)。

## 6. 持续追问和模型授权

### 谁决定下一步

[Investigator.ask](../../src/main/v2/agent.ts) 为一个问题建立 `Turn`，保留假设、步骤、证据引用、预算与停止原因。两种模式共享 `Collector.run` 的对象校验和证据记录。

- 本地模式由 `intent` 识别有限的提问类型，`nextLocal` 根据新观察选择下一个合法动作。解释已有判断可以零次调用。`localFocus` 仅沿同范围、判断版本连续、上次只点名一个对象的指代链回溯，详见[点名追问](named-followup.md)。[findPeer](../../src/main/v2/access-peer.ts) 可根据已观察的访问位置寻找合适的对照。跨机比较要用各自核实的映像及偏移，不能把绝对地址当成共同对象。
- 模型模式每轮调用 [preparePlan](../../src/main/v2/planning.ts) 重建可见事实和 `K…` 动作目录。`B+` 一轮允许选择一个预组批次，可能含两项动作。`D3` 可以选多个独立目标。两者都按实际动作数扣减工具额度，选择为空即可结束。模型无法直接打开其他文件、传入任意调试命令或批准网络请求。
- 匿名问题只投影预定义的目的和核对主题，如“访问目标与范围”或“相关线程的调度状态和等待原因”。目录附上本轮实际可用工具的能力与限制。切换样本范围时重新组装目录和引用，问题中的文件名不能隐式选择新的外发字段。现有授权带有投影版本号，新增默认外发项后必须重新核准，旧配置与密钥独立保留。
- 对支持工具和结构化输出的 Ollama 原生模型，取证前可以选择工具，已有新记录后改用可继续或停止的结构化计划。只要求解释时直接复核。约束只列本轮可见的动作和证据编号，计划依然由模型选择，接收端继续独立校验。限额和结果判据与兼容协议一致。
- 函数调用形式只接受一次 `submit_plan`。没有函数调用时，文本要返回相同形状的 JSON。`decodePlan` 校验字段、选择、预算、重复项、本轮可见的证据以及模块名，并筛查明显的强归责和百分比。模型可提出待验证的解释，不能以一个回复改写正式判断。

`interpret` 生成本地回答，其依据放在 `localRefs`。模型意见和引用在 `modelNote`、`modelRefs` 单列。[checkModelFacts](../../src/main/v2/model-facts.ts) 对部分可核实事实标出未直接引用和疑似冲突，例如交接方向、请求目标或访问操作。规则只识别有限表达，引用有效不能保证文字推断正确。取得新结果后先清除此前的模型意见，避免旧解释看起来已经核对过新证据。如果最后一次操作耗尽预算，可能只有更新后的本地判断。

### 每轮送给模型的上下文

`preparePlan` 在本机重新投影结构化事实，当前实现会裁剪模块、栈、帧、线程、查询和尝试记录，提供部分省略计数和截断标记。它只取最近三次同范围提问的意图、变化标记及仍可见的部分引用，另带本轮近期动作。上一轮全文、全部原始记录和整份案件不会自动拼接进下一次请求。点名问题还会限制历史引用和动作目录，避免通过选项反推出未授权的名字。

默认不附本轮问题原文、真实模块名及版本。模块使用本次投影内的别名。授权问题原文后，文字中手写的路径、模块或版本会原样出现，即使未勾选对应结构化字段。只允许把本轮明确点名且能在所选样本中唯一核实的对象与投影关联。匿名投影仍含停止码、角色、关联和证据编号，需按敏感调查信息对待。

### 一次模型请求的顺序

1. [ModelVault](../../src/main/v2/models/settings.ts) 管理模型配置与凭据。可选仅内存或系统保护存储。更换服务端点不沿用旧密钥。`configId` 来自随机代号和公开配置。保存配置不会发出案件请求。
2. [ModelGateway.testConnection](../../src/main/v2/models/index.ts) 经单独确认，用内置合成问题探测能力。探测可能产生费用。能力保存在本次网关实例中，重启后需要重测。兼容性降级发生在能力选择阶段，案件请求不会偷偷切换目的地。
3. `prepare` 生成一次性请求对象。`previewOf` 给出实际端点、模型、协议、完整业务正文、字节数及其摘要，不含鉴权头。首次授权、要求逐次确认或本轮首次发送问题原文时，`Workspace.consent` 等待用户答复。允许自动追加的授权不保证每次都弹窗。
4. `Grant` 绑定本案、获准样本、字段、服务配置、实际端点、有效期和剩余额度。新授权有效期 8 小时。重新提交授权范围时先撤销并保存旧授权，再准备预览。拒绝或准备失败不会恢复原来的宽范围。选择更小范围时仍按本轮范围投影。
5. 发送前再次检查范围及余额，预扣次数和正文大小，保存 `request` 原文与 `sending` 账目。`ModelGateway.send` 只消费同一实例准备的对象一次。[transmit](../../src/main/v2/models/transport.ts) 拒绝重定向，返回回执或错误。发送失败、取消或状态未知也保留预扣。`completed` 指收到了网关回复，后续计划仍可能未通过业务校验。
6. 模型不可用、输出被拒、用户取消或预算用尽时停止本轮，保留已经取得的本地事实和停止原因。撤销只能阻止后续使用，无法收回已经送出的内容。本机回环服务也可能转发请求。协议与凭据细节见[模型网关](models.md)。

### 预算口径

| 边界 | 当前实现 |
| --- | --- |
| 单个问题 | 最多 8 次调查动作、3 次模型请求、90 秒。计时覆盖等待确认。一次动作可能包含重开或恢复符号等维护查询，不能用动作数代替底层帧数。 |
| 正文和用量 | 问题正文总上限 72,000 字节，包含系统指令、结构化数据和协议封装。每次要求最多 1,000 输出 token。另按已返回的用量检查 24,000 输入与 3,000 输出额度。输入是事后扣减，供应方未报告时无法精确限额或推算费用。 |
| 案件授权 | 当前界面新授权默认 6 次、160,000 字节，用户可调整。每次新授权有自己的余额，历史预扣仍可查。账号的月度账单上限需另行管理。 |
| 无进展 | 只有本轮同样本、同代、同操作实际新增的完整或部分观察计作进展。模型连续两轮无进展就停止。本地连续三次无进展且下一候选并非特定线程时停止。也可能因没有合适动作提前结束。 |

这些上限见 [agent.ts](../../src/main/v2/agent.ts) 和 [Chat.tsx](../../src/renderer/v2/Chat.tsx)。它们限制成本和重复尝试，并不能证明自主策略优于固定批次。比较时参见[对照实验](experiment.md)和[实验样本评测](eval-lab.md)。

## 7. 落盘、恢复和导出

[profileDirectory](../../src/main/v2/profile.ts) 区分安装态与开发态，默认分别放在 `%LOCALAPPDATA%\KernelDumpAgentV2`、`%LOCALAPPDATA%\KernelDumpAgentV2-Dev`。显式 `--user-data-dir` 优先。桌面验收需使用独立目录。下表路径均相对于所选数据目录。

| 位置 | 内容及保留范围 |
| --- | --- |
| `cases.sqlite` 及 SQLite 辅助文件 | 当前用户的案件索引、案件快照、证据原文块。用户选入的原始转储仍在原位置。 |
| `model-profile-v2.json` | 服务配置和密钥状态所需的元数据。端点和模型名可读，持久化密钥使用系统保护。仅内存密钥退出后丢失。 |
| `public-cache/` | 经过核验的公开符号或内核映像。缓存目录可在本机共用，样本是否启用分别记录。 |
| `debugger-enhancement/` | 独立安装的开发者增强组件，按上游版本和工作进程摘要区分。 |
| `lab-samples/` | 本机生成的实读演练文件，按案件 ID 隔离。删除演练只清理身份和内容仍可验证的生成文件。 |
| `scratch/`、`browser/` | 原生工作进程临时目录与 Electron 会话目录，独立于案件库。 |

[Vault.connect](../../src/main/v2/vault.ts) 尝试使用 Electron 的系统安全存储。系统保护不可用时使用内存数据库，不打开原磁盘库，也不会明文保存案件。已有案件无法解锁时保留原件并统计锁定数量。磁盘写入失败会提示当前视图可能尚未保存。

每案有独立的随机密钥。`cases` 存系统保护过的密钥、加密索引摘要与案件快照。`blocks` 按案件、编号、序号存加密原文块。每条记录最多 16 MiB，按 128 KiB 分块。`Vault.save` 将快照、摘要和本次原文置于同一事务。`Vault.raw` 校验连续序号、认证标签、字节数和摘要。数据库仍有明文 ID、时间、序号与长度等元数据。这些保护不覆盖公开缓存、转储、剪贴板和用户已导出的文件。

`Workspace.request` 处理 `remove` 时调用 `Vault.remove` 删除本地案件和关联块。普通案件的原始转储、公共缓存、模型配置及外部导出副本保留。数据库删除不构成对系统备份或磁盘残留的安全擦除承诺。

图谱、版本比较和导出各自从案件取数。

- [buildGraph](../../src/shared/v2/graph.ts) 建立当前范围内的节点、边、证据引用及缺口，[layoutGraph](../../src/shared/v2/layout.ts) 负责布局，[Graph.tsx](../../src/renderer/v2/Graph.tsx) 管理交互。布局相邻不能当作因果或调用证据。图谱使用单样本或全案范围。
- [报告投影](../../src/main/v2/reports/projection.ts) 重新构造结构化内容，默认隐藏真实模块名、版本和复测原文，不直接拼入用户问题、调试原文或模型回复。勾选复测原文可能带出人工记录的敏感信息。
- `Workspace.report` 同时生成 HTML 与摘要并发出预览令牌。`consumeReport` 核对案件、令牌、判断版本和两份重新生成的完整文本。令牌单次使用。`host.output` 只交付预览内容，HTML 采用新建写入，拒绝覆盖已有文件。详见[离线导出](reports.md)和[报告引用](report-evidence.md)。

## 8. 运行时与降级排查

安装版从 `resources/native` 读取基础工作进程、四个微软调试库、许可和清单。开发版的同名目录还含开发组件。[after-pack.cjs](../../scripts/after-pack.cjs) 在打包副本中排除 `symsrv.dll` 和 `msdia140.dll` 并更新清单。用户可在确认许可后另行提供或下载指定版本原包来安装 DIA，详见[增强组件](enhancement.md)和[第三方说明](../../THIRD-PARTY-NOTICES.md)。[check-package.mjs](../../scripts/check-package.mjs) 核对应用归档、运行库、许可和当前构建内容，发布流程见[分发验收](distribution.md)。

| 现象 | 优先查看 |
| --- | --- |
| 历史可见，实读不可用 | `Snapshot.engineIssue`、[discoverEngine](../../src/main/v2/enhancement/index.ts) 和 `localWorker`。仅增强目录异常时，桌面可带警告回到已核验的基础组件。基础目录或路径核验不可用时，依赖它们的操作会停止。 |
| 案件重开后线程页无法继续 | `reopen`、`threadInstance`、`bindThreadQuery`。从第一页重新枚举，核对当前线程对象。 |
| 已有 PDB 仍不能继续提问 | 先查 `symbolSnapshot` 与 `symbol-rollback`，再看最新重载路径、身份和类型能力。用仍获授权的目录重建视图。 |
| 有授权但没有发出请求 | 查连接测试状态、`configId`、授权范围、过期时间和余额，再看 `Turn.stop`。没有 `SendRecord` 时不能把准备预览当作已发送。已有未知账目也不能推断远端未收到。 |
| 证据增加但判断版本没变 | 分别看 `Evidence`、`Turn.steps` 与 `Judgment`。会话维护、失败记录、已知事实的重复解释不一定改变判断。 |

## 9. 新增一个调查动作

参考已有的 `powerDetails` 或 `faultDetails`，按下列顺序确认改动是否必要。

1. 写出适用条件、需要的已知对象、预期新增事实、冲突反例和缺页时允许的最强结论。已有结构化记录可以回答时，优先扩展判断与展示。
2. 需要新读数时，先更新 [原生协议](../../src/shared/v2/native.ts)、[C++ 分派](../../native/v2/session.cpp) 和 `bridge.ts` 响应校验。若可复用现有操作，新增业务动作即可，无需重复创建底层命令。记录不完整时必须说明原因。
3. 更新 `Action`、`actionShape`、`allowed`、`actionKey`、`toQuery` 和 `assign`。测试错误对象、分页中断、重开、符号换代和取消后旧引用保留。检查新增事实是否需要在符号重载后重新取得。
4. 将该事实接入本地判断、假设、`options` 和所需的追问路径。模型端独立评估最少可见字段、别名、引用和动作目录。不要把原始调试回复整体加入模型请求。补一条缩小到单样本或 A / B 后不带第三份内容的测试。
5. 按用户实际需要接入证据页、图谱、版本差异和离线报告。可点击的新关联必须能够追溯到本案证据，并标明事实、缺口或推测。涉及打包依赖变更时同步复核许可文件。

从仓库根目录执行以下分组，分别验证采集恢复、调查授权与展示边界。这些单元测试使用合成材料或替身。

```powershell
node --import tsx --test tests/v2-reopen.test.ts tests/v2-collector-integrity.test.ts tests/v2-reload-dependencies.test.ts tests/v2-vault.test.ts
node --import tsx --test tests/v2-investigator.test.ts tests/v2-agent-grant.test.ts tests/v2-ask-scope.test.ts tests/v2-plan-validation.test.ts tests/v2-model-facts.test.ts
node --import tsx --test tests/v2-graph.test.ts tests/v2-revisions.test.ts tests/v2-report-provenance.test.ts
```

这些检查无法证明 Windows 调试器在目标系统上的真实行为。原生改动还应按[原生引擎说明](native.md)运行 `npm.cmd run test:engine`。调查动作涉及网关时再运行 `npm.cmd run test:operations` 和 `npm.cmd run test:gateway`。后两组会使用本机临时回环服务。评测结果请注明材料来源和使用的规划器，不能把替身通过率当作模型准确率。
