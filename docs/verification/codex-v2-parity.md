# Codex Remote Compaction V2 源码对照

> 上游引用固定到同一个发布提交。本扩展一栏描述当前实现，客户端回归使用真实 Pi 适配器和可控响应。

## 结论与审计边界

本扩展是在 Pi 上实现 **Codex Remote Compaction V2 请求与不透明结果重放协议**的适配器。它在正常 Responses 请求的输入末尾追加 `compaction_trigger`，收集完成事件前的唯一压缩项，按预算保留普通用户的文本和图片，并在后续请求中重放检查点。对应实现见 [上游请求构造][attempt]、[输出收集][collector]、[历史保留][retention]及本地 `remote.ts`、`protocol.ts`、`retention.ts`。

适配范围限于客户端可观察的请求、流和历史。Pi 负责认证、模型路由、会话事件及可选的文字摘要。服务端如何生成、加密和解释 `encrypted_content` 需要独立验证，摘要质量、模型兼容性、缓存命中、费用和延迟也需通过真实服务对照测量。

## 版本固定

| 对照对象 | 名称 | 固定 commit | 用途 |
| --- | --- | --- | --- |
| Codex 稳定版基线 | `rust-v0.177.4` | `50c90d2e9294930c2a5ee77eb106498f1e2a096e` | 核对 V2 协议、启用的默认行为和适配差异 |

GitHub 于 **2026-12-12 21:59:07 UTC** 发布此稳定版，`prerelease` 为 `false`。附注标签对象 `14cc20e95e9a22439fdd9a5ae1a52a6b3269263e` 指向表中的提交。[稳定版发布记录][stable-release]、[发布元数据][stable-release-metadata]、[标签对象][baseline-tag]。

## 逐项对照

| 范围 | Codex `rust-v0.177.4` | 本扩展 | 判断 |
| --- | --- | --- | --- |
| 启用条件 | `TokenBudget` 默认关闭。常规路径按 provider capability 选 V2 或本地压缩。配置型 provider 可覆盖能力，默认识别 OpenAI 和 Azure Responses，另有专用 provider 声明 V2。 | 显式 `compat.remoteCompaction` 优先，否则根据两个 Responses API 和模型 ID 的 `gpt` 子串判断。允许自定义 provider 和同源端点。 | Pi 使用自己的模型配置契约。 |
| 功能请求头 | 会话始终把 `remote_compaction_v2` 加入 beta feature 列表，旧配置项标为 Removed。 | 通过 Pi 的请求头变换器为压缩请求合并该标识，固定走 SSE。 | 标识相同，应用范围和传输策略各由宿主决定。 |
| 响应精简 | 默认请求省略工具列表回显、逐项用量归属、增量序号及初始推理密文。 | 只为 V2 补充默认请求头，保留模型与认证的显式设置。 | 是否省略由服务端决定。 |
| 端点与 V2 触发 | 使用正常 Responses 路由，输入以 `CompactionTrigger` 结尾。 | 验证 Pi 的 Responses 端点或同源覆盖端点，展开唯一的旧检查点标记后追加末尾 trigger。 | 核心请求协议对应。 |
| 请求声明 | 非空基础指令作为 `input` 的 developer 前缀。增量工具模式读取历史里的工具声明，Responses Lite 将剩余声明放进 `input`，其他路由使用顶层 `tools`。 | Pi 负责序列化和认证。快照匹配时复用实际观察到的完整 wire 前缀、工具声明和缓存字段。 | 保留 Pi 普通请求的布局与顺序，包括适配器使用的顶层 `instructions`。 |
| 结构化输出 | 已知旧模型省略最终答案的 JSON Schema，其他模型沿用该轮格式。 | 仅为旧模型去掉 V2 的 `text.format` 中的 JSON Schema，保留其他设置。 | 避免摘要受到最终答案格式的限制。 |
| 思考等级 | 支持的 OpenAI 模型默认可在窗口内固定原始 effort，并用 `configuration_update` 表达调整。压缩可复用仍受支持的 pin。 | 本表以 `reasoningEffortUpdates.enabled` 关闭为准。使用 Pi 的序列化，快照匹配时复用观察到的 reasoning。开启后，标准 Responses 使用窗口基线和去重规则，Pi 1.7.0 的 Codex Responses 沿用 Pi 已生成的基线和变化。 | Codex 的窗口 pin 和 Pi 的请求快照各有生命周期。 |
| 压缩前容量裁剪 | 估算基础指令与历史，按模型的有效窗口从尾部替换连续工具输出。用户消息、函数输出和自定义工具输出才可携带尺寸提示，显式保留的条目可阻止裁剪。 | 使用请求模型窗口的 95%，估算并裁剪序列化后的历史，原样接回请求级尾部。按同样的来源规则配对尺寸提示。 | 裁剪范围和无元数据分组对应，Pi 的 95% 固定，Codex 可按模型调整。 |
| 文本与密文估算 | 普通文本每 4 个 UTF-8 字节估 1 token，向上取整。压缩密文每 12 字节估 1 token，向上取整。文本截断保留头尾。 | 同样估算 `compaction`、`compaction_summary` 和带密文的 `context_compaction`，`reasoning` 独立估算。文本截断保持 Unicode 字符边界。 | 都是客户端预算估值，实际 tokenizer 由模型服务决定。 |
| 图片预算 | 普通图片按 7,373 字节估计。原图探测尺寸，按 32px 方块计费，最多 10,000 个。原图文件引用取上限，探测失败取普通估值。使用 32 项 SHA-1 LRU。 | 采用相同估值常量和 LRU 容量，用 Pi 的 `resizeImage` 解码获取原图尺寸，并在单次请求内共享 URL 估值。 | 某些图片尺寸可读但像素解码失败，两端会取不同估值。 |
| 保留顺序与预算 | 符合目标范围的显式固定项独立保留，其他组按 64,000 token 预算从新向旧选择，再恢复原序。媒体与相邻标签一起保留。存在待投递邮件时，摘要可插入其前。 | 对普通用户及 HookPrompt 组采用同一固定预算和文本、图片选择规则，检查点的替换历史以不透明压缩项结尾。 | 对应普通用户文本和图片，摘要位置由各自的历史模型决定。 |
| 特殊上下文与元数据 | 结合 contextual fragment、HookPrompt、AgentMessage、音频和来源元数据。默认允许符合条件的客户端工具输出跨窗口保留。 | 使用 Pi 消息来源与标记文本，剥离 skill 前缀，用 saxes 解析 HookPrompt。 | Pi 覆盖自己能表达的上下文子集，XML 接受范围有差异。 |
| 输出校验 | 收到首个 `Completed` 即结束收集，要求此前恰好一条 compaction 的 `OutputItemDone`。 | 首次成功完成决定结果，要求非空密文。仅 Pi Codex Responses 路径接受状态为 `completed` 的 `response.done`。 | 首次完成前的计数规则对应。Pi 对成功终态与密文另有约束。 |
| 重试与传输 | 手动和回合前、回合中压缩沿用 provider 流重试额度。回合结束后的 V2 每种传输最多额外重试 2 次。特定连接失败可持续等待。 | 手动和 `willRetry` 溢出恢复使用完整配置，其他自动压缩最多额外重试 2 次。只走 SSE，每次尝试最多一次 fetch。 | Pi 的触发原因与 Codex 阶段无法一一对应，具体边界见第 4 节。 |
| 失败与回退 | 特定换模型场景可用当前模型再尝试 V2。原生文字压缩由入口按能力选择，V2 失败返回错误。 | 无检查点时可交给 Pi 原生摘要。已有兼容检查点时，确认暂时故障后可保留加密项并生成增量文字摘要。 | 保留 Pi 的文字恢复策略。 |
| 不透明重放与模型兼容 | 持久化替换历史、响应 ID、模型 `comp_hash` 和窗口等元数据。 | v1 检查点绑定后端与保留消息的精确指纹。同后端可以切换模型，由服务端判定是否接受旧加密项。 | Codex 的模型兼容性校验超出 Pi 的后端绑定范围。 |
| 小窗口准备与检查 | 在已知 `comp_hash` 不同或降到更小窗口且预算不足时，可先用旧模型压缩。 | 被动切换模型，下一次 V2 选择启动压缩时的对话模型，普通请求窗口由 Pi 和 provider 处理。 | 两端对换模型和缩窗采用各自的会话流程。 |
| 生命周期、状态刷新与用量 | 有 PreCompact/PostCompact hooks。完整安装重建上下文、记录窗口与状态基线，重新估算活动用量。 | 通过 Pi 会话事件安装检查点，返回 Pi provider Usage 和 `tokensBefore`，对重放历史中的明文图片应用 Pi 设置。 | Pi 的事件、状态和统计口径由宿主定义。 |

## 1. V2 请求协议确实有直接移植依据

手动和自动压缩先检查默认关闭的 `TokenBudget`，再读取解析后的 provider capability。配置型 provider 支持显式 `v2` 或 `unsupported`，缺省时按 OpenAI 或 Azure Responses 判断，专用 GCP provider 声明 V2。[功能默认值][token-budget-feature]、[手动入口][task]、[自动入口][auto-task]、[配置型 provider][provider]、[GCP provider][gcp-provider]。

V2 先克隆并裁剪历史，再准备模型可见输入与工具，发送时追加 trigger，生成检查点的输入则排除 trigger。HTTP transport 使用 `POST /responses` 和 SSE。会话始终声明 `remote_compaction_v2`，Responses 请求用 `x-codex-beta-features` 传递该标识。[准备请求][attempt]、[追加与移除 trigger][trigger]、[HTTP 端点][endpoint]、[会话功能列表][session-header]、[请求头][client-header]。

Codex 默认发送 `x-codex-exclude: tools,usage.attribution` 和 `x-codex-exclude-stream-fields: delta.sequence_number,reasoning.added.encrypted_content`。前者请求省略工具列表回显与逐项用量归属，后者省略增量序号和推理项创建时的密文，完成项仍可携带密文。需要逐项归属时，Codex 只在第一个头中指定 `tools`。[上游请求头][client-header]。

扩展仅在 V2 请求中补齐这两个默认值。Pi 将认证请求头交给 `transformHeaders`，适配器另行合并模型请求头。扩展检查两处配置，按名称忽略大小写，尊重空字符串与认证层显式删除。每次重试都使用当次认证结果。依据见 `node_modules/@earendil-works/pi-ai/dist/models.js:437-444`、`node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js:207-238`、`node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js:1283-1300`。

插件在 Pi 的普通 Responses 请求形状上追加 V2 trigger，通过 Pi 注册器发送请求。文字回退走独立的 Pi 原生摘要路径。实现见 [remote.ts](../../src/remote.ts)、[protocol.ts](../../src/protocol.ts)、[fallback.ts](../../src/fallback.ts)。

## 2. 请求复用与工具声明的明确边界

Codex 用同一套客户端构造普通及 V2 请求。V2 根据原历史中有无工具声明选择基础指令，再根据投影后的 `additional_tools` 判断是否只保留 WebSearch 的声明。客户端把非空基础指令放入 developer 前缀，Lite 将非空工具声明放入 `input`，其他路由使用顶层 `tools`。缓存 key 可以由会话派生、由宿主指定或省略，请求可携带缓存 TTL。[V2 请求准备][attempt]、[Responses 序列化][client-request]、[缓存 key 策略][cache-key]。

插件按会话、模型、后端、源历史前缀、有效提示词、思考等级、工具及设置匹配快照。匹配时复用观察到的实际前缀，包括中途工具加载、隐藏工具投影、工具搜索与配对记录，以及 provider 钩子改写的历史。扩展识别普通请求末尾的单条 Pi 思考等级更新，V2 的尾部由私有的对话结束边界划定。V2 尾部为空且新增历史在助手输出前写入同一等级的更新时，可以移除旧尾部并拼接，V2 只发送该次等级切换的一条更新。尾部归属有歧义或用户项无法对应到 Pi 消息来源时，采用 Pi 当次序列化的历史。发送前移除内部边界，检查点只展开一次。临时提示词恢复到其未改变的源提示词时也可匹配。没有快照时由 Pi 序列化，依赖服务端会话引用的快照只复用独立字段。[请求复用验证记录](request-reuse.md)、[request-snapshot.ts](../../src/request-snapshot.ts)。

独立字段包括已观察到的 `prompt_cache_key`、`prompt_cache_options` 的模式与 TTL、`parallel_tool_calls` 和 `text`。Pi 的工具选择仍由适配器决定。凭证、响应 ID、预热操作、旧输出上限和传输标志由当前请求单独决定。[Codex 请求字段][client-request]。

Codex 的 GPT-5、GPT-5.1、GPT-5.2、GPT-5.4-Nano 系列使用最终答案通道生成摘要，GPT-5.2-Codex 除外。扩展沿用上游的名称规则，先移除可选的 `openai.` 前缀，再匹配系列名及其连字符后缀，排除以 `gpt-5.2-codex` 开头的名称。对这些旧模型，扩展在组装 V2 请求后仅移除 `type` 为 `json_schema` 的 `text.format`，保留 `verbosity` 等其他字段。若没有剩余字段，一并省略 `text`。其他模型保留格式和严格性设置。普通请求及其快照不受影响。[模型规则][attempt]、[格式序列化][schema]、[remote.ts](../../src/remote.ts)。

Pi 在 context hook 之后应用隐藏工具投影，未公开可见性修订号。只改变隐藏状态且有效提示词、公开工具列表、选择和设置都保持一致时，旧快照仍可能复用。没有快照时，由会话声明序列化的工具也可能与普通请求的隐藏投影不同。后续扩展及模型服务仍可影响最终载荷和缓存命中。[request-snapshot.ts](../../src/request-snapshot.ts)。

Codex 默认开启 reasoning effort override，受 provider 和模型支持约束。压缩可以复用已有 pin，模型目录撤销对该 effort 的支持时跳过它，失败不改变 live pin。请求副本会过滤不支持的 `configuration_update`，支持时合并相邻更新并保留最后一项。Pi 按当前 thinking level 与匹配快照构造请求。[默认配置][token-budget-feature]、[支持条件][effort-support]、[压缩读取 pin][effort]、[请求副本处理][client-request]。

### 持续推理

`/persistent` 仅支持 `openai-responses` 的 `gpt-6.3-astra`。Pi 仍管理用户选择的等级和文字摘要。普通对话与 V2 在检查点展开后投影同一份持续模式历史。V2 使用压缩开始时捕获的记录，重试不读时钟。

#### Codex WebSocket

使用 `openai` 的 WebSocket 传输且普通请求带有 `pi-openai-ws/src/transport.ts:248-255` 的可枚举标记时，沿用已固定的基础等级。中途开启或关闭时，[追加有效等级变化](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/tests/suite/reasoning_effort_override.rs#L688-L749)，持续模式的 [等级映射](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L37) 为 `disabled`。首次采样就开启时，基础等级为 `disabled`。独立思考等级扩展的同名标记不可枚举。识别前的手动 V2 沿用普通等级设置。若在 WebSocket 与 SSE 间切换，扩展在下一次请求前清除原通道的模式和历史。

扩展按响应 ID 关联完成的回复，用首个输出项的 ID 或工具调用 ID 定位历史边界。每次恢复已发送的开发者消息和工具声明，只在模式切换、任务开始、期限刷新或时间提醒到期时追加对应的内容。切换回普通模式时，追加撤销指令。完整压缩后在新窗口重新建立指令和基础等级。参见 [Codex 指令变化](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/context/world_state/persistent_mode.rs#L95-L210)、[WebSocket 续接条件](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/client.rs#L1863-L1894) 和 `pi-openai-ws/src/transport.ts:1330-1369`。

[Codex 的上下文更新](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/session/world_state.rs#L60-L118)随历史保存。Pi 的 `context` 钩子修改消息列表后，会把历次系统更新合并到开头，见 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js:101-105,1006-1041`。支持中途系统消息的模型上，扩展用 Pi 的 `getCurrentSystemMessage` 核对合并结果。仅当原对话逐条一致，且插入的自定义消息能用类型和时间戳与原消息区分时，才在替换检查点之前还原系统更新的位置。对话被裁剪或改写、合并结果不同或消息来源有歧义时保留 Pi 的结果。若较早执行的 `context_with_system` 钩子主动生成完全相同的合并结果并插入备注，Pi 没有标记区分这两种来源，扩展也会还原更新的位置。[回归测试](../../tests/persistent-history.test.ts)覆盖携带任务、指令变化、工具加载、模式切换及重载。增量续接只能证明发送的历史一致，服务端命中量需要另查用量。

[Pi 适配指令与时间预算](../../src/persistent-instructions.ts) 取自 [Astra 模型目录的行为约定](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/models-manager/models.json#L87-L128)，保留任务跟进、验证、沟通和范围限制，省略 Codex 专用的审批和多代理接口。初始预算为 24 小时。同一任务满 12 小时后，首次采样从当时起再给 24 小时。跨过多个间隔只更新一次。每个新窗口首次采样附带当前 UTC 时间，后续采样距上一次提醒至少 1 秒才追加。参见 [采样顺序](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/session/turn.rs#L635-L660)、[提醒和刷新规则](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/session/time_reminder.rs#L239-L302)。

[本地时钟](../../src/persistent-clock.ts) 通过 `additional_tools` 声明 [读取 UTC 时间](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/tools/handlers/current_time.rs#L61-L86) 和 [可中断等待](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/tools/handlers/sleep.rs#L26-L55)。Pi 在生成请求前确定可执行工具，扩展预先注册并隐藏普通函数声明。只有发给当前任务的 steering 可以打断等待。Pi 在工具循环结束后才投递 follow-up，因此不因它提前唤醒。输入钩子早于入队，后续扩展拦截的 steering 也可能唤醒等待。依据见 `node_modules/@earendil-works/pi-agent-core/dist/agent.js:303`、`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:184-202`、`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1363-1382,1612,1770-1785` 和 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:460-467,513-523`。

[Codex 工具注册](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/tools/spec_plan.rs#L1643-L1679)按模型能力和功能开关提供时钟。Pi 的本地工具按需启用。重载后 Pi 不再持有之前的隐藏列表，普通对话和无快照的 V2 都按原始声明匹配本地时钟及成对的移除记录。若其他扩展注册了同名工具，保留其声明。依据见 `node_modules/@earendil-works/pi-ai/dist/utils/transcript.js:40-49,105-124` 和 `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1110-1118,1363-1381`。

#### 公开 Responses API

[公开协议](https://developers.openai.com/api/docs/guides/persistent-reasoning) 使用 `reasoning.experimental.persistent.deadline` 和托管 `clock` 工具，省略固定等级与历史中的等级更新，不发起续期。

Pi 以 `store: false` 发送请求，常规历史只序列化推理、消息及本地工具调用。扩展用 `provider_stream_event` 接收原始输出，在 `message_end` 按响应 ID 确认归属。后续请求通过唯一且连续的输出 ID 或工具调用 ID 定位原位置，补回截止时间、时间提醒及托管时钟调用和结果。若其他扩展删除或重排了定位所需的条目，扩展跳过这一组。完整 V2 检查点接管已压缩历史，文字摘要只保留仍在会话中的记录。依据见 `node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js:256-265`、`node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js:227-307,486-491,531-533`、`node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.js:240-251`。

#### Pi 集成与验证

Pi 的流式缓存预热复用原请求回调。持续推理请求进行中，扩展通过 `cache_warming_decision` 阻止重复发送。依据见 `node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js:203-245`。离线验证覆盖两次工具调用间的压缩、重试、超长输出及状态栏计时。服务端是否识别该协议、接受 V2 与持续模式的组合并保留原截止时间，需要在实际网关验证。

Pi 原生页脚分别绘制思考等级和扩展状态。扩展用临时空组件找到原生页脚，复用其渲染结果，仅更换模型旁边的等级标签。已有自定义页脚或 RPC 使用 `setStatus`。依据见 `node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/footer.js:198-262`、`node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js:2043-2059`。

## 3. 历史裁剪和保留算法的对应范围

Codex 在投影历史、附加已执行工具调用和追加 trigger 之前，仅估算基础指令和历史。从尾部连续工具输出开始，函数与自定义工具输出替换为固定文案，工具搜索输出清空 `tools`，遇到独立非输出项或受保留策略保护的项停止。Pi 在序列化及检查点重放后以历史段执行相同方向的裁剪，再将已识别的请求级尾部原样接回，例如 Pi 本次附加的 `configuration_update`，最后追加 trigger。历史里的同类更新仍属于历史。Codex 默认有效窗口比例为 95%，可由模型调整，Pi 固定取准备请求的模型窗口的 95%。[上游请求顺序][attempt]、[裁剪算法][trim]、[窗口默认值][window-default]、[模型窗口计算][window]、[remote.ts](../../src/remote.ts)。

只有用户角色的消息、函数输出和自定义工具输出可与紧随其后的尺寸提示成组。裁剪输出时移除所属提示，搜索输出后的提示保持独立。Codex 还根据来源元数据将客户端创作或带显式保留策略的提示独立分组，并可配对显式保留的相邻调用与输出。Pi 用条目形状与标记文本识别提示，元数据规则限于 Codex。[上游分组][notice-groups]、[history-groups.ts](../../src/history-groups.ts)。

两端按条目内容估算 UTF-8 字节，每 4 字节向上取整为 1 token。`compaction`、它的别名 `compaction_summary` 和带密文的 `context_compaction` 单独按 `ceil(密文 UTF-8 字节数 / 12)` 估算。`reasoning` 密文仍先按 `max(floor(字节数 × 3 / 4) − 650, 0)` 估算可见字节。文本截断在字符边界保留头尾，省略标记另外计入输出。[条目估算][estimates]、[压缩密文公式][encrypted-estimate]、[压缩项别名][compaction-item]、[文本截断][text-budget]、[context-window.ts](../../src/context-window.ts)。

普通图片按 7,373 字节估算，约 1,844 token。`original` 图片按 32px 方块计费，最多 10,000 token，文件引用取上限。Codex 按字节识别格式并只读取尺寸，Pi 用 `resizeImage` 解码以取得尺寸，失败时两者均回退普通估值。因此，只有尺寸可读的图片可能在 Codex 得到原图估值，在 Pi 则走普通估值。两者跨请求缓存成功和失败的估值，使用 32 项 SHA-1 LRU，Pi 还在一次请求内共享 URL 估值。[图片常量与缓存][image-cache]、[上游尺寸探测与回退][image-estimates]、[image-budget.ts](../../src/image-budget.ts)。

普通消息在固定的 64,000 token 内从新向旧选择，再恢复原顺序。附属提示占用预算。边界文本可截断，含图片的边界消息从后向前选取，图片与相邻标签需一起放入，放不下的媒体会占据保留边界。Codex 默认启用 `compaction_image_budget` 和客户端工具输出保留，客户端 developer 消息保留默认关闭。Pi 采用普通用户文本、图片和 HookPrompt 的规则。[保留预算][retention-budget]、[选择算法][retention-selection]、[媒体保留][media-retention]、[功能默认值][features]、[retention.ts](../../src/retention.ts)。

Codex 先完整保留适用于当前线程或子线程的显式固定项，这些项不消耗普通消息预算。选组后，再按原位置放回仍然活跃的完整上下文。扩展按 Pi 消息来源识别可保留的明文，不根据文本猜测固定策略或活动状态。上游还为支持音频的 OpenAI 模型管理录音预算。当前 Pi 用户消息只包含文本和图片，见 `node_modules/@earendil-works/pi-ai/dist/types.d.ts:370-374`。[固定项选择][retention-selection]、[活跃上下文][active-context]、[历史构造][retention]、[音频条件][audio]。

Codex 将普通用户、已知上下文片段和 HookPrompt 分开识别。其 HookPrompt 使用 quick-xml 0.41.0 反序列化 `@hook_run_id` 和直接文本，拒绝空白 ID。Pi 的 saxes 解析接受范围有差异，例如某些带 XML 声明或 DOCTYPE 的输入在 Codex 可识别为 HookPrompt，在 Pi 会作为普通文本处理。[quick-xml 锁定版本][xml-version]、[XML 结构][hook-xml-fields]、[HookPrompt 解析][hook-xml]、[上下文分类][contextual]、[事件映射][event-mapping]、[retention-input.ts](../../src/retention-input.ts)。

Codex 对部分 AgentMessage 按作者、接收者、类型与 10,000 token 上限保留。还可参照之前普通推理已读的位置，把摘要插入第一条待投递邮件及后续输入之前。Pi 检查点的替换历史始终以不透明压缩项结尾。[AgentMessage 选择][client-retention]、[待投递邮件与摘要位置][pending-mail]、[checkpoint.ts](../../src/checkpoint.ts)。

## 4. 输出校验、重试与失败行为必须分别评价

Codex 在首个 `Completed` 停止收集，要求此前收到恰好一条 compaction 的 `OutputItemDone`。最终 `response.output` 不计入，`response.created` 也不重置计数。Pi 同样用首个成功完成及此前的条目决定结果，并要求密文非空。只有 `openai-codex-responses` 将显式成功的 `response.done` 归一化为 `response.completed`，Rust Codex 的 SSE 解析器跳过该别名。Rust Codex 可将 `response.incomplete` 的 `interrupted` 原因映射成 `Completed`，Pi 的 V2 安装要求成功终态，不接受 incomplete。[上游收集器][collector]、[上游事件解析][events]、[protocol.ts](../../src/protocol.ts)。

Codex 前台 V2 对建流和收流使用同一个重试循环。手动压缩、回合前和回合中的压缩使用 provider 流重试配置，缺省为 5 次，上限 100 次。回合结束后的 V2 每种传输最多额外重试 2 次。满足条件的非内部会话在非 Bedrock 后端发生连接失败时，默认允许回合结束前的压缩持续等待网络恢复。切换 WebSocket 到 HTTPS 时仍遵守服务端重试截止时间，切换后重置计数。[手动压缩阶段][manual-phase]、[重试循环][retry-loop]、[阶段与传输策略][retry-policy]、[配置默认值][retry-defaults]、[配置上限][retry-config]、[连接重试默认值][network-default]。

扩展只走 SSE，按 `session_before_compact` 的 `reason` 和 `willRetry` 分配额外重试次数。手动压缩和会重试当前对话的溢出恢复使用完整的 `retry.provider.maxRetries`。其他自动压缩取配置值与 2 的较小值。未设置时默认额外重试 2 次，设为 0 时不重试。每次尝试最多一次 fetch，provider 内部重试为 0。各次尝试独立收集输出，复用首次准备的请求体和后端，重新通过 Pi 认证并检查会话归属。重定向交给 provider 与 fetch。[重试额度](../../src/remote-retry.ts)、[调用入口](../../src/index.ts)、[请求发送](../../src/remote.ts)。

Pi 在工具调用后继续对话前和回复结束后都可能发出 `threshold` 且 `willRetry` 为 `false` 的事件，因此两种情况均沿用两次上限。成功回复超过窗口时也可能触发 `overflow` 且 `willRetry` 为 `false`。依据见 `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:620-630` 和 `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:436-444,2451-2462,2484-2489,2525`。

普通 HTTP 429 和明确的 `server_is_overloaded`、`policy_capacity_unavailable` 容量故障需要有效的服务端建议才重发。Codex 从 `Retry-After` 解析整数秒或 HTTP 日期。`response.failed` 从 `response.error.headers` 取建议，独立容量错误优先取 `error.headers`，其次取事件顶层 `headers`。已知的流内限流码先读建议头，再尝试文案里的等待时间。真正的 `response.incomplete` 若原因为 `content_filter`，可按本地退避策略重试。[HTTP 错误转换][http-errors]、[流内错误与建议][stream-errors]、[Retry-After 解析][retry-after]、[重试分类][error-policy]、[SSE 事件分派][events]。

Pi 额外接受优先级更高的 `retry-after-ms`，使用先墙钟后单调钟的采样次序，建议等待高于 Pi 有效正数上限和 60 秒中的较小值时停止重发。本地退避只用于允许退避的错误。建议头仅接受可见 ASCII、空格和制表符，限流文案只以 ASCII 空白分隔。与 Codex 的表示差异：Fetch 合并重复 HTTP 头（Codex 取首值）；流内 JSON 数字形式的头值经 JavaScript 数字转换（例如 `0.0` 读为 `0`，超过 `2^53` 的整数会舍入）；RFC 850 日期的日期与时间之间须为空格。标准 `Retry-After` 秒数在 `2^63` 到 `2^64`（不含）之间按超出等待上限处理，不受操作系统影响；超出 `u64` 或无法表示截止时间的秒数视为缺少建议；Pi 的 `retry-after-ms` 数值溢出视为超出等待上限。[retry_after.rs][retry-after]、[remote-retry.ts](../../src/remote-retry.ts)。

Pi 对 HTTP 采用 `408`、`409`、`429`、`500`、`502`、`503`、`504` 状态白名单。永久 `error.code`（包括 `usage_limit_reached` 和 `usage_not_included`）可否决白名单，429 另查 `error.type` 的用量或配额限制，并尊重 `x-should-retry: false`。Codex 按错误映射和重试策略处理状态，其中部分永久码受状态约束。Codex 将结构合法的未知 `response.failed` 码归为通用可重试错误，Pi 要求已知暂时故障证据，拒绝把未知码、限流字样或畸形失败字段用作重试依据。扩展的网络错误分类器同时用于等待响应头和读取响应体，识别明确的网络错误码和 `DOMException` 的 `TimeoutError`。`openai-codex-responses` 的响应头计时器会产生这个 `TimeoutError`，标准 `openai-responses` 的 SDK 则产生 `AbortError`，该错误不触发重试。成功流有进展但缺少终止事件的 EOF 也是暂时故障。取消、会话变化和无效输出会终止尝试。[Codex 永久错误映射][terminal-errors]、[HTTP 错误转换][http-errors]、[流内错误映射][stream-errors]、[Codex 重试分类][error-policy]、[remote-retry.ts](../../src/remote-retry.ts)。

Pi 的两个适配器都可能在独立 `error` 帧停止，扩展按实际终止的记录判断。Rust Codex 跳过未识别的独立错误，继续读后续记录。Pi Codex Responses 适配器跳过空 `data:`，标准 Responses 的 SDK 会把空数据当作 JSON 解析错误。[独立错误分派][standalone-error]、[SSE 读取][sse-reader]。

Codex 入口按 capability 选择本地或 V2 压缩。V2 失败时，特定场景可切换到当前模型继续尝试 V2，失败路径返回错误。Pi 有意保留文字回退：当前会话在没有检查点时可调用原生摘要，已有兼容检查点时只对已确认的暂时故障做分层恢复。分层保留旧密文，文字摘要只读取本次移出的明文。关闭 V2 或模型不支持时也使用原生文字压缩。会话变化会丢弃旧请求结果，仅切换模型时则完成已启动的压缩。安装后若当前后端不兼容，扩展提示无法重放。[Codex 模式选择][task]、[模型回退][fallback-v2]、[index.ts](../../src/index.ts)。

## 5. 后端身份、comp_hash 与持久化并不等价

插件以 provider、API、认证解析后的 base URL 和 endpoint 绑定 v1 检查点，并精确校验保留消息指纹。重放还要求请求包含可唯一定位的压缩摘要和可验证的消息来源。条件不符时，普通请求继续使用 Pi 可读取的上下文。插件的模型切换流程保持被动，普通 payload 路由仍由 Pi 负责。[capability.ts](../../src/capability.ts)、[checkpoint.ts](../../src/checkpoint.ts)。

Codex 另存压缩响应 ID、`compaction_model_hash`、窗口和状态等信息。两个已知 `comp_hash` 不同，或降到更小模型窗口且预算不足时，Codex 可先用旧模型压缩。Guardian 等特定消费者还校验 producer/reviewer hash。Pi 的同后端重放资格以客户端后端身份为依据，由服务端判定旧密文能否跨模型使用。[历史安装元数据][installation]、[切换模型与缩窗][model-switch]、[检查点 hash 校验][checkpoint-hash]。

## 6. 钩子、上下文刷新和 usage

Codex 先执行 PreCompact，再执行压缩和安装，成功后执行 PostCompact。PostCompact 仍可停止该轮，已安装的历史保持生效。完整替换使用 replacement step 与 world state 重建窗口前缀和上下文，恢复活跃的额外上下文，并保留压缩快照之后的目标编辑。收集器在决定压缩项能否安装之前记录已消费的用量，也处理 incomplete 用量。[压缩钩子][hooks]、[上下文重建][initial-context]、[历史安装][install]、[流用量结算][collector]。

Codex 还提供默认关闭的后台推测压缩。候选安装会验证模型、窗口前缀与认证归属，再拼接实时后缀。Pi 通过 `session_before_compact` 接入当前会话的前台流程，使用 Pi 系统声明和检查点，返回 provider Usage 与 `preparation.tokensBefore`。[功能默认值][features]、[后台候选安装][background-install]、[前缀归属与拼接][prefix-replacement]、[index.ts](../../src/index.ts)。

自动压缩期间追加的用户指令由宿主投递。Codex 在继续请求前检查待处理输入。Pi 在下一轮准备完成后检查新增指令，回合结束后也会根据队列继续对话。扩展不另建队列。[Codex 的检查][queued-input]、`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:97-124`、`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:2627-2632`。

Pi 的图片阻止设置作用于新鲜上下文和检查点重放中的明文图片。保存记录保持原样，关闭图片读取期间成功生成的新检查点可保留发送过的占位符。设置的作用范围限于客户端可见的图片内容。[protocol.ts](../../src/protocol.ts)。

## 7. 可以和不可以作出的声明

可以说本扩展使用基线版本的 V2 trigger 和不透明结果协议，移植普通用户文本、图片保留规则，并结合 Pi 的认证、事件、历史和缓存字段实现重放。快照满足约束时复用普通请求中观察到的工具声明和历史前缀。

完整运行时对齐和服务端效果需要各自的证据。这里的源码及离线测试仅覆盖列出的客户端规则和 Pi 适配边界。线上比较需固定服务端与模型版本、输入及工具状态。

## 8. 验证与复现边界

测试通过真实的 Pi 会话、模型注册器和 provider 适配器构造请求，模型响应使用可控 fixture。配置竞争使用独立 Node 子进程，重定向使用本机 HTTP 服务。

| 范围 | 关键回归场景 |
| --- | --- |
| 历史裁剪和保留 | 压缩项密文估算、尺寸提示来源、带与不带可复用前缀的请求级尾部，以及文本、图片的预算边界。 |
| 工具声明与请求前缀 | 两种 Responses API 下复用完整 wire 前缀，包括临时提示词、中途隐藏工具、历史投影、缓存字段及单次检查点展开。 |
| 请求格式与请求头 | 旧模型系列、GPT-5.2-Codex 例外、缓存键和文本设置，两个适配器在本机 HTTP 网关自定义路径、重定向及显式覆盖场景的请求头。 |
| 终止与重试 | 首次完成时检查唯一压缩项，覆盖手动、阈值及两类溢出的重试额度、Codex 适配器的成功别名、服务端重试建议、暂时错误、永久错误、取消及固定请求体和后端。 |
| 文字回退与检查点 | 普通文字回退、兼容暂时故障的分层恢复、图片阻止与跨后端降级。 |
| 会话与配置 | 被动换模型、会话归属和配置跨进程竞争。 |

开发和测试使用锁文件中的 Pi 1.5.0。最低支持版本见[安装说明](../../README.md#安装)。

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run pack:check
```

[stable-release]: https://github.com/openai/codex/releases/tag/rust-v0.177.4
[stable-release-metadata]: https://api.github.com/repos/openai/codex/releases/479869332
[baseline-tag]: https://api.github.com/repos/openai/codex/git/tags/14cc20e95e9a22439fdd9a5ae1a52a6b3269263e
[provider]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/model-provider/src/capabilities.rs#L45-L67
[gcp-provider]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/model-provider/src/gcp/mod.rs#L83-L92
[attempt]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_attempt.rs#L99-L244
[trigger]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_attempt.rs#L276-L349
[endpoint]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/endpoint/responses.rs#L165-L196
[session-header]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/mod.rs#L1559-L1571
[client-header]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/client.rs#L3061-L3103
[features]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/features/src/lib.rs#L2721-L2757
[token-budget-feature]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/features/src/lib.rs#L2541-L2564
[client-request]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/client.rs#L1266-L1422
[cache-key]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/client.rs#L802-L810
[effort-support]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/client.rs#L746-L750
[effort]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/reasoning_effort.rs#L94-L144
[notice-groups]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_history.rs#L54-L110
[trim]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_history.rs#L112-L231
[window-default]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/openai_models.rs#L410-L412
[window]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/openai_models.rs#L579-L585
[text-budget]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/utils/output-truncation/src/lib.rs#L70-L132
[estimates]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/context_manager/history.rs#L1542-L1668
[encrypted-estimate]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/protocol.rs#L3897-L3908
[compaction-item]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/models.rs#L1403-L1421
[image-cache]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/context_manager/history.rs#L1572-L1593
[image-estimates]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/context_manager/history.rs#L1756-L1818
[retention]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L585-L631
[retention-budget]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L98-L100
[retention-selection]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L775-L921
[client-retention]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L654-L718
[media-retention]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_media.rs#L20-L134
[pending-mail]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_pending_input.rs#L1-L49
[xml-version]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/Cargo.lock#L12925-L12933
[hook-xml-fields]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/items.rs#L132-L140
[hook-xml]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/items.rs#L815-L823
[contextual]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/context/contextual_user_message.rs#L82-L124
[event-mapping]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/event_mapping.rs#L178-L206
[collector]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L438-L583
[events]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L465-L561
[standalone-error]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L405-L416
[sse-reader]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L641-L712
[retry-loop]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L358-L436
[retry-policy]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/responses_retry.rs#L103-L218
[error-policy]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/error.rs#L515-L591
[http-errors]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/api_bridge.rs#L133-L294
[terminal-errors]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/error.rs#L134-L246
[stream-errors]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses_error.rs#L12-L123
[retry-after]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/http-client/src/retry_after.rs#L13-L38
[task]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/tasks/compact.rs#L52-L105
[auto-task]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L1945-L2056
[fallback-v2]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_installation.rs#L129-L182
[hooks]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L180-L300
[initial-context]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact.rs#L92-L124
[installation]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_installation.rs#L213-L315
[background-install]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2_installation.rs#L80-L99
[prefix-replacement]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/compaction_replacement.rs#L37-L99
[install]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/mod.rs#L5248-L5413
[model-switch]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L1844-L1936
[checkpoint-hash]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/history/src/compaction_checkpoint.rs#L14-L56
[schema]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/common.rs#L535-L553
[active-context]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/context/world_state/additional_context.rs#L185-L227
[audio]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_audio.rs#L45-L55
[manual-phase]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/compact_remote_v2.rs#L154-L175
[retry-defaults]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/model-provider-info/src/lib.rs#L75-L81
[retry-config]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/model-provider-info/src/lib.rs#L571-L575
[network-default]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/features/src/lib.rs#L1808-L1812
[queued-input]: https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L843-L860
