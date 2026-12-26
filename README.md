<div align="center">
  <img src="resources/v2-icon.svg" width="68" alt="Kernel Dump Agent">
  <h1>Kernel Dump Agent V2</h1>
  <p><strong>Windows 内核崩溃调查工作台</strong></p>
  <p>从一份转储定位现场，拿第二份验证假设，把能复核的证据交给研发。</p>
  <p><code>Windows x64</code>　<code>DbgEng</code>　<code>本机优先</code>　<code>2.0.0-beta.1</code></p>
  <p><a href="docs/v2/usage.md">十分钟上手</a>　·　<a href="docs/v2/architecture.md">架构与源码</a>　·　<a href="docs/v2/verification.md">验收记录</a>　·　<a href="docs/v2/contributing.md">参与开发</a>　·　<a href="https://github.com/CWDONG404/kernel-dump-agent/tree/legacy/v1">V1 归档</a></p>
</div>

![三份合成转储的定向调查。工作台将 A 与 B 的故障指令和访问目标交叉核对，并标出两个可回查的相对偏移。](docs/images/v2-peer-alignment.png)

**这三份转储，为什么先追 B？** 左边的 A、C 在同一位置出错，但补查 A 后发现，它写入的位置恰好对应 B 的故障指令。工作台于是调取 B 的访问目标，反向验证了第二个偏移。现在有理由把 A、B 放在一起检查对象来源，仍然没有证据把责任归给某个驱动。

上图来自可运行的 **选样 · 甲**。转储由本机生成，读取和追加查询由真实 DbgEng 完成，选样使用本地规则。本文全部界面来自 Windows 应用与导出的 HTML，使用明确标注的合成材料。

## 先试一次，不需要 API Key

已有验收包时，将 ZIP **完整解压到本机固定磁盘**，运行 `Kernel Dump Agent V2.exe`。也可在系统策略允许时使用按用户安装的 x64 安装器。当前为未签名测试版，安装包暂未在 GitHub 发布。遇到应用控制拦截请遵守组织策略。

1. 在开始页选 **两份对比 → 开始实读**。两份 `0x7E` 的故障指令都落在 `ExampleIO.sys` 同一偏移。
2. 点 **补查访问目标**，再打开 **样本对比 → 仅显示差异**。A 写入内核映像范围，B 写入零地址。
3. 点表内的 `E…` 查看这次读取。进入 **判断历史**，看新增记录怎样改变原先的归并依据。

![两次 0x7E 经补查出现了不同的写入目标。对比表按字段提供可点击的记录编号。](docs/images/v2-lab-differences.png)

<details>
<summary><strong>从源码运行</strong>　Windows x64 · Node.js 24 · Visual Studio C++ 工具链</summary>

在本机目录检出仓库。预先安装 PowerShell 7、MSBuild、MSVC v143 和 Windows 11 SDK。依赖准备步骤可能联网，调试运行库需遵守[第三方条款](THIRD-PARTY-NOTICES.md)。

```powershell
git clone https://github.com/CWDONG404/kernel-dump-agent.git
cd kernel-dump-agent
npm.cmd ci
npm.cmd run runtime:install
npm.cmd run check:runtime
npm.cmd run check:native
npm.cmd run native:build
npm.cmd run dev
```

仅看合成回放可用 `npm.cmd run analyze -- --demo`。检查、构建、安装载荷复核与 ZIP 生成分别见[贡献指南](docs/v2/contributing.md)和[分发说明](docs/v2/distribution.md)。

</details>

## 什么时候值得打开它

| 现场问题 | 可以核实什么 | 仍需什么 |
| --- | --- | --- |
| `0x7E` 报在系统模块，第三方驱动是不是受害者？ | 交叉核对停止参数、异常记录和保存的指令指针，分开查看故障位置、读写目标与可用栈 | 查对象的来源、生命周期及更早的写入 |
| `0x9F / 3` 休眠或恢复超时 | 沿本机受阻 IRP 查看请求槽、设备路径、电源目标及完成例程位置 | 交接时序需要同一事件的日志或其他独立记录 |
| `0x9F / 4` 怀疑 PnP 持锁线程 | 区分停机 CPU 与经核实的持锁线程，检查可读的调度状态、等待原因与栈 | 快照无法还原完整等待历史 |
| 同批次多台机器报错 | 一案 1–3 份，按文件指纹去重、比对映像和偏移，逐对保留共同点、反例和缺口 | 是否同一缺陷需复现和修复验证 |

其他受支持的内核转储也可做基本检查。可读范围取决于转储类型、实际保留的页和符号能力。实时诊断转储与已发生蓝屏的判断分开呈现。详见[现场核验](docs/v2/scene-integrity.md)与[实时转储边界](docs/v2/live-dump-codes.md)。

### 用反例决定复测怎么分组

三台机器都在电源切换中超时，路径里都有同一过滤驱动。一开始，它们很像同一个缺陷。追加核实时，B 仍在发送前排队，C 已把请求交给下层。A 的交接区间缺失，不能算作任何一边。

![合成回放的证据图谱。B 的发送前排队与 C 的下层交接组成反例，A 保持未知。](docs/images/v2-graph.png)

图中每条有调查意义的线都能回到记录。点 **B / C** 核实冲突，再分组安排复测。图中队列与交接信息来自**合成回放**。普通内核转储未必保留这段历史，真实案件可通过 [WinDbg 接管与人工回填](docs/v2/windbg.md)补充，人工材料保留独立来源。

<details>
<summary>展开查看同一案件的对比表、符号中心和离线报告</summary>

**样本对比**　只问 B / C 时，A 可以作为界面参照，模型的结构化样本范围限于 B / C。

![按样本排列的交接对比与调查助手](docs/images/v2-compare.png)

**符号中心**　定位模块、加载范围、期望 PDB、实际加载文件和可用类型。文件存在、标识匹配与字段可解析是三项不同检查。

![合成模块的符号匹配、延迟加载、导出及缺口](docs/images/v2-symbols.png)

**交接报告**　附上摘要和能离线打开的单文件 HTML。报告用交接号和记录编号回查，默认隐藏模块名、版本及复测原文。

![浏览器实际打开的匿名离线报告，首屏引用本次分查的直接观测](docs/images/v2-standalone-desktop.png)

</details>

## 模型怎样参与调查

工作台先完成本机初查。随后可以在 **本地规则** 和授权模型之间选择。前者按已实现的调查规则取证，后者从主进程列出的可用动作中选择下一步。用户可限定全案、一对或单个样本，随时查看实际动作、返回内容、证据引用与停止原因。

```mermaid
flowchart LR
  UI["调查工作台"] --> Case["案件与授权"]
  Case --> Agent["本地规则 / 模型规划"]
  Agent --> Guard["只读动作校验"]
  Guard --> Engine["每份转储的 DbgEng 进程"]
  Engine --> Log["分块证据与判断版本"]
  Log -->|新证据| Agent
  Log --> View["对比 · 图谱 · 报告"]
```

- **有新问题时才补查。** 例如检查相关线程、对比电源操作或核对异常的下层 I/O 状态。已有记录也可按编号追问，例如「E008 第 2/3 帧是否在同一模块？」请以当前案件的编号为准。
- **模型没有命令行入口。** 它提出假设、预期、动作编号与引用。主进程验证范围、目标、额度和编号后才执行。单次问题最多 3 次模型请求、8 项工具操作、90 秒，可能提前停止。
- **证据与意见分开。** 新增观测可以修正旧判断。无效引用、服务失败或预算耗尽会留下停止说明。工具执行成功不代表解释正确。

可选 OpenAI、DeepSeek、Kimi、兼容接口、Ollama 和 LM Studio。不同服务的工具与结构化输出能力需要实际探测。详见[模型配置](docs/v2/models.md)、[调查引擎源码](src/main/v2/agent.ts)、[证据存储](src/main/v2/vault.ts)和[对照实验](docs/v2/experiment.md)。

## 数据边界

原始转储留在本机。符号联网、选装调试组件和发送模型请求分别控制。授权前可检查目的地址、字段和正文。默认模型投影包含问题类别和结构化现场信息，模块使用别名。自由文本可能含有敏感信息，发送问题原文需要另外核准。即便连接到回环地址，也应确认服务不会转发到云端。

案件快照与原文块加密存入本机 SQLite，密钥受当前 Windows 用户环境保护。转储、公开符号缓存、剪贴板与已导出文件不在该保护范围内。[符号来源](docs/v2/symbols.md) · [选装 DIA](docs/v2/enhancement.md) · [报告字段](docs/v2/reports.md)

## 已验证到哪一步

| 验收 | 结果 |
| --- | --- |
| 冻结代码 | 513 项单元与规则测试通过。另有 7 项下一阶段验收提案未满足，已保留失败记录与复现方法 |
| 调试链路 | 真实 Windows x64 DbgEng 读取本机生成的转储。测试覆盖符号核实、缺页、上下文冲突、重开和原件不变 |
| 交付物 | ZIP 实窗首次启动、追加取证和历史恢复通过。安装器载荷通过提取运行，未签名安装器在干净沙盒被策略拦截 |
| 模型 | 本机模型曾自主选取工具并触发真实读取。三样本定向选样仍不稳定，尚未证明 D3 优于 B+ |
| 实际事故 | 未使用企业转储或已确认根因的现场样本，当前没有真实归因准确率 |

V1 侧重单次诊断和报告。V2 将调查记录、追问、符号变化、样本对和复测保存在同一案件。下一阶段优先验证已知根因样本、模型何时停查以及可信分发。详见[研发演进](docs/v2/EVOLUTION.md)、[验证明细](docs/v2/verification.md)与[验收版本说明](docs/v2/release-notes.md)。

**版本与许可**　[旧版分支](https://github.com/CWDONG404/kernel-dump-agent/tree/legacy/v1) · [v0.5.0](https://github.com/CWDONG404/kernel-dump-agent/tree/v0.5.0) · [V2 研发历史](https://github.com/CWDONG404/kernel-dump-agent/commits/v2/rebuild/)
仓库目前公开源码，`package.json` 仍标注 `UNLICENSED`，尚未选定开源许可证。第三方组件各自的许可见[说明](THIRD-PARTY-NOTICES.md)。
