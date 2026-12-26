# V2 模型网关

案件可全程使用本地规则。读写模型设置不会连接服务。点击测试连接会向所选服务发送合成请求，可能产生费用。即使地址指向本机，服务本身也可能转发数据或调用云模型。开始调查前，请核实实际推理位置与服务的数据保留规则。

## 配置与协议

基础地址填写到版本前缀，省略具体接口名。请使用服务实际允许的模型标识。预设仅提供可编辑的模型名，不会查询账户列表并替换模型。

|服务|基础地址示例|自动选择时首先尝试|
|---|---|---|
|[OpenAI](https://developers.openai.com/api/docs/guides/migrate-to-responses)|`https://api.openai.com/v1`|Responses|
|[DeepSeek](https://api-docs.deepseek.com/)|`https://api.deepseek.com`|Chat Completions|
|[Kimi 开放平台](https://platform.moonshot.cn/docs/guide/start-using-kimi-api)|`https://api.moonshot.cn/v1`|Chat Completions|
|[Ollama](https://docs.ollama.com/api/openai-compatibility)|`http://127.0.0.1:11434/v1`|Chat Completions|
|[LM Studio](https://lmstudio.ai/docs/developer/openai-compat)|`http://127.0.0.1:1234/v1`|Chat Completions|
|自定义兼容服务|自有 HTTPS 地址或明确的回环地址|Chat Completions|

- OpenAI、DeepSeek 和 Kimi 预设固定基础地址并要求密钥。其他地区的服务或自建代理应单独选择自定义配置。Ollama 和 LM Studio 预设只允许回环地址。
- 远程服务必须使用 HTTPS。HTTP 只接受 `127.0.0.1`、`[::1]` 和 `localhost`。HTTP 的 `localhost` 保存时规范化为 `127.0.0.1`。基础地址不接受凭据、查询串、片段、路径跳转或接口后缀。地址和模型名会作为公开设置保留，切勿将敏感内容放在这些字段中。
- 当前仅维护一份活动配置。若省略 `apiKey` 和 `keyMode`，仅在服务商和规范化基础地址完全相同时保留旧凭据。切换端点会丢弃旧凭据，不会携带到新服务。`keyMode: 'remove'` 可单独移除密钥。
- `memory` 只在主进程内持有密钥，程序退出后需要重新输入。`encrypted` 通过 [Electron safeStorage 异步接口](https://www.electronjs.org/docs/latest/api/safe-storage) 保护本地存储。解密后会核对绑定配置。加密不可用时保存失败，无法解密时状态为 `locked`，请重新输入或移除密钥。Windows 的用户级保护不能隔离同账户下的其他应用。网关不读取环境变量中的模型密钥，也不迁移旧版密钥。
- `model-profile-v2.json` 保存公开配置、随机数和可选密文。`configId` 只使用公开配置和随机数生成，不含密钥摘要。更换配置或密钥将使旧授权失效。重启后内存密钥的代号不再可用。

## 测试连接究竟验证了什么

`testConnection` 只发固定任务和随机校验值。正常探测发出 3～5 个请求，每次请求设定最多 1024 个输出 token。服务可能采用不同的计费口径。单次请求的超时时间为 1～300 秒，默认 90 秒。取消和超时都不能撤销已被服务接受的请求。

1. 验证当前模型能够返回完整的非空回复。仅在自动模式下，首次协议返回 404、405 或 501 时才会在同一基础地址试另一个协议。认证失败、限流、重定向和网络错误会停止探测。
2. 请求一次合成函数调用。仅当回复确实包含指定函数和唯一允许的随机参数时，才标记 `tools` 可用。仅声称执行成功的文字不算通过。
3. 通过原生 JSON Schema 要求返回单字段对象，核对字段和值，得到 `structured`。若未通过，再测试 `json_object` 模式，得到 `jsonMode`。原生结构化已通过时不再单独测试 JSON 模式，可在 `probes` 中区分未测和未通过。
4. `capabilities` 只在主进程当次运行缓存。可查看协议、探测时间和各次 HTTP 状态、用量。改变配置、重新探测或重启后旧预览失效。

简单样本通过只能说明服务在这些输入上的行为。不能据此保证服务严格执行任意 schema、模型具有调查能力，或服务端不记录数据。不同服务对 [工具调用](https://developers.openai.com/api/docs/guides/function-calling) 和 [结构化输出](https://developers.openai.com/api/docs/guides/structured-outputs) 的支持程度不同。对真实协议、模型质量和费用仍需在获得授权后独立验证。

## 案件请求与审计边界

1. 主进程按案件授权筛选业务字段，检查证据和预算，组装 `ModelRequest`。仅接受 `system`、`user`、`maxOutputTokens` 和可选的 `tools` 或 `responseSchema`。工具与结构化输出不能同时指定。仅支持函数工具，不接收 URL、请求头、服务端内置工具或任意调试命令字段。
2. `prepare` 不访问网络。它冻结单次请求并返回 `prepared.preview`，包含完整 JSON 正文、实际地址、模型、协议、模式、配置代号、UTF-8 字节数和 SHA-256 摘要。预览不含授权头。工具探测失败会拒绝工具请求。结构化输出不足时，预览将显示 `json` 或 `prompt`，并在正文中加入明确的 JSON 约束。
3. 调查主控只把预览交给界面，保留主进程内的 `prepared` 原对象。每次发送前都应重新核实案件授权范围、实际端点、模型、配置代号和预算，并先记录待发送状态。`send` 只接受本实例刚准备的对象，成功、失败、取消均单次消费，禁止自动重试、重定向和协议切换。
4. 完整业务请求上限为 512 KiB，读取响应上限为 1 MiB。OpenAI 预设 Chat 以及所有 Responses 请求显式传 `store: false`，其他兼容服务由其自身规则决定数据留存。每次请求独立，不依赖服务端上一轮的对话 ID。
5. 主控保存 `reply.receipt` 或 `ModelGatewayError.receipt`，其中无指令正文、证据正文和密钥。`dispatched` 表示已交给传输层，不能据此证明服务器已接收。未知 token 用量为 `null`。收到完整用量但内容被拒绝或截断时，账目仍保留已知用量。配置错误或失效预览等传输前拒绝可能没有回执。
6. 返回的工具名必须属于当前请求，参数必须为可解析的 JSON 对象。文本拒绝、协议错误、过长和不完整响应不会转化为有效调查结论。网关不执行工具，不自行判断引用真伪。主控仍需校验参数的业务 schema、具体样本、证据 ID、动作权限和预算。JSON 输出经过对象格式检查，不能代替主控的字段级校验。

### 案件授权与重新配置

- 授权绑定本案、模型配置、端点、样本集合、允许字段、请求和字节上限，最多有效 8 小时。没有自动续额。普通追问消耗原额度，原文选项每个问题均需再确认。账目区分预扣与已收到响应。
- 在授权表单取消会保留旧授权。带着新授权范围点击“查看完整请求”时，先撤销旧授权并落盘，准备失败或拒发均不会恢复原授权。若落盘失败，应用阻止发送并提示先核实存储。再次确认后按新上限计数，保留本案原始账目。额度限制请求数量和正文量，不等同于费用上限。
- 切换服务或编辑端点而没有输入新密钥时，设置界面保存会明确移除旧密钥，即使编辑后的地址会被规范化为同一地址。失败的网络复测清除此前能力状态，重新探测需要单独同意。
- 范围校验及拒发测试使用 `node --import tsx --test tests/v2-agent-grant.test.ts`。桌面验收另以一次性合成值验证 Windows 用户加密保存、重启后读取、内存模式退出清空与端点变化，不使用真实凭据。

## 无真实模型的验收

- `node --import tsx --test tests/v2-model-gateway.test.ts` 使用注入的合成传输和内存密钥替身，验证协议、探测、绑定、失败账目和取消。
- `node --import tsx --test tests/v2-model-loopback.integration.ts` 仅在 `127.0.0.1` 随机端口启动临时 HTTP 服务，核实实际字节和重定向阻断。需运行环境允许进程访问自身回环端口。

这两组测试均不连接真实模型，也不会读取现有设置、案件、转储或用户凭据。正式服务可用性和模型效果仍需在另获授权后验收。
