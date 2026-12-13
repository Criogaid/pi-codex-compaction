# 实际请求复用与会话集成测试验证记录

> 下文先说明当前实现，再保留各轮历史验证记录。历史记录中的依赖版本、测试总数和耗时只适用于对应提交。完整源码对照见 [Codex V2 源码对照](codex-v2-parity.md)。

## 当前边界

V2 保留结构化工具声明和历史工具加载记录。会话、模型、后端、历史前缀和当前设置匹配时，复用普通请求的完整 wire 前缀，以及系统指令、思考、并行工具调用、输出格式、verbosity、缓存模式和 TTL、缓存键、服务等级。临时提示词恢复到同一源提示词后仍可匹配。该轮结束后，Pi 报告基础提示词，只要最后一次请求的其他输入保持一致，快照仍可复用。没有可用快照时由 Pi 序列化会话声明。Pi 未公开隐藏工具投影的修订号，因此只改变隐藏状态而公开输入不变时，旧快照仍可能被复用。

最近一次普通请求显式设置并实际使用了强制提示词（含空字符串），且历史前缀仍匹配时，V2 才沿用它；当前提示词须等于当时的源提示词或强制文本。V2 只折叠匹配的前缀，随后新增的系统消息保留原位。回到较早的会话树位置或 `context` 处理器删除压缩摘要时，V2 由 Pi 重新序列化历史，不沿用强制前缀。只在部分普通请求中折叠历史的 `context` 处理器，也可能让下一次普通请求的系统消息布局与 V2 不同。

快照记录检查点重放前的 input 和逐项上下文来源。普通请求的末项如果是 Pi 形状的单条 `configuration_update`，就识别为候选请求尾部。V2 用私有的对话结束边界划定当次尾部。如果两个请求都没有尾部，直接拼接。如果 V2 尾部有一条可识别的更新，就用它替换普通请求的更新。如果 V2 尾部为空，新增历史以同一等级的更新和助手输出开头，也可以移除旧更新，接上新的历史。两种替换都会复用观察到的前缀和字段。

在以下情况下，采用 Pi 当次的 input 和字段，并移除私有边界。

- 旧请求有更新、V2 尾部为空，且新增历史的开头没有同一等级的更新。直接移除旧项可能丢掉仍然生效的等级。
- V2 显示更新仍属于请求或已移到回复前，但旧末项无法确认为 Pi 的更新。例如前置扩展替换旧更新或在它后面追加消息。拼接可能把旧更新继续留在历史里。
- V2 的对话结束边界后有多项或未知项，或移除旧请求的末项后，旧前缀仍比 Pi 当次在拼接点之前序列化的历史包含更多更新。前一种情况无法确认如何替换，后一种可能把前置扩展追加项之前的原更新留在历史里。

普通请求钩子只看到到达它的请求体。追加项如果和历史完全无法区分，扩展也无法判定追加者的意图。两个私有边界都在发送前移除，检查点在普通请求和 V2 中各重放一次。预热操作和诊断响应 ID 不随缓存策略复用。普通请求依赖 `previous_response_id`、`conversation` 或 `item_reference` 时，仅复用独立参数，历史由 Pi 从本地完整上下文重建。

观察到的用户项数量与 Pi 消息来源无法对齐时，也只复用独立字段，由 Pi 重建历史。若当次序列化的用户项仍无法对齐，这些来源不明的项参与远程压缩，但一律排除在检查点的明文保留范围之外。

源历史从会话管理器独立读取。捕获投影和每次 provider 序列化时均验证源历史与会话、模型、后端未变。压缩时验证源历史仍是当前历史的完整前缀。新尾部若与投影独有内容重合，由 Pi 重新序列化，以免重复或删除消息。本扩展在所有 `context` 处理器之后于 `context_with_system` 投影检查点。请求中被其他扩展改写的摘要或保留消息按角色、时间戳、工具调用 ID 和自定义类型对应回已精确校验的原消息，统一替换为一次 marker。请求缺少摘要或来源有歧义时跳过重放及快照发布。

两个内置 Responses API 在传输重试前调用一次 `onPayload`，重发使用该次序列化结果。Agent 级重试重新执行 `context`。Anthropic 和 Bedrock 严格工具降级时会为同一 `context` 再次序列化并调用 `onPayload`。请求绑定因此保留到助手 `message_end`，`agent_settled` 也清理尚存绑定。预热可沿用 `onPayload`，其回调没有待发布绑定时保留已发布快照。

两种 Responses API 的回归测试覆盖本轮临时提示词结束后的字段复用、历史文本投影和显式缓存断点、中途隐藏的 additional_tools 和工具搜索声明、重开会话后的再次压缩，以及整次重试的请求体一致性。离线测试验证请求内容。服务端缓存命中率需通过实际服务测量。

V2 对完整 SSE 请求与收集过程重试，额外次数取决于[压缩触发原因和 Pi 的 provider 重试设置](codex-v2-parity.md#4-输出校验重试与失败行为必须分别评价)，内层 HTTP 重试为 0。首次准备完成后固定请求体与后端，后续尝试重新认证并校验会话归属。压缩期间切换模型不取消请求，也不丢弃结果。`openai-codex-responses` 的响应头计时器产生 `DOMException` 的 `TimeoutError`，扩展在压缩信号仍有效且有重试额度时重发。标准 `openai-responses` 的 SDK 响应头超时以 `AbortError` 到达 fetch 包装器，该错误不触发重试。读取响应体的网络错误也走同一分类器，例如两种适配器收到 `TimeoutError` 都可重发。无效或重复的压缩输出、永久错误和取消会终止尝试。重定向沿用 provider 和 fetch，传输固定为 SSE。

检查点重放绑定后端和保留消息指纹。同后端模型切换继续重放；后端不匹配或消息投影失败时跳过加密历史，普通请求继续使用可读取的上下文。wire 层要求 marker 恰好出现一次，只替换 marker 本身，其他钩子在同一项前后添加或合并的内容保持不变。扩展不额外限制普通 payload 的模型路由，模型选择也不会触发准备压缩。后续 V2 使用当前对话模型，窗口处理由 Pi 和 provider 决定。

已有 V2 检查点也允许原生文字摘要回退。文字摘要无法解读加密历史，成功后它成为活动上下文；原持久化检查点保持不变。配置保存使用跨进程锁，检查点图片重放遵守当前图片读取设置。

这些检查仍受本扩展的钩子位置限制。之后执行的 `context_with_system` 处理器会看到 marker，之后执行的 `before_provider_request` 钩子对请求体的修改不进入快照。离线 fixture 的验证范围是客户端请求与状态。回归范围与运行命令见[对照记录](codex-v2-parity.md#8-验证与复现边界)。

### Pi 1.7.0 的思考等级更新

下表来自 `openai-codex-responses` 的普通请求与 V2 模拟 SSE 验证。“前置请求钩子”控制的是第一条用户输入、`prompt_cache_key`、`text` 和 `service_tier` 的改写。原记录未单独记载内置 `reasoningEffortUpdates.enabled` 的值，紧随其后的验证分别明确关闭和开启。相同前缀是从 input 开头连续相等的项数。“一次更新”指该次思考等级切换的更新。

| 场景 | 前置请求钩子 | 相同前缀 | V2 更新数 | 字段相同 |
| --- | --- | ---: | ---: | --- |
| 等级不变 | 关闭 | 9/9 | 0 | 是 |
| 等级不变 | 开启 | 9/9 | 0 | 是 |
| 改为 `high`，回复后立即压缩 | 关闭 | 10/10 | 1 | 是 |
| 改为 `high`，回复后立即压缩 | 开启 | 10/10 | 1 | 是 |
| 改为 `high`，完成三次工具调用再压缩 | 关闭 | 16/16 | 1 | 是 |
| 改为 `high`，完成三次工具调用再压缩 | 开启 | 16/16 | 1 | 是 |
| 改为 `high` 并收到回复，重开会话后直接压缩 | 关闭 | 10/10 | 1 | 是 |
| 改为 `high` 并收到回复，重开会话后直接压缩 | 开启 | 2/10 | 1 | 否 |

立即压缩且启用前置钩子时，基线提交 `32611e0` 只保留 `2/10` 项，三个改写字段均不同。追加一条用户项、追加用户项和第二条更新、用用户项替换旧更新这三种变化均触发重建，V2 各发送一条 `high` 更新。重开会话会清除内存快照。前置钩子禁用时，Pi 可以重新得到相同的序列化。

Pi 1.7.0 的 `openai-codex-responses` 将第一条带有效采样等级的同模型助手输出对应的等级用作顶层基线。后续变化写到对应输出前，尚未产生回复的变化写到请求尾部。没有这样的历史输出时，Pi 用当前请求的等级建立基线。标准 `openai-responses` 启用中途更新时，Pi 使用固定的 `medium`，并在每次相关输出前和尾部写入采样等级。开启内置改写后，前者保留 Pi 序列化的 effort，后者继续按窗口提取基线并去重。离线对照在首轮 `low` 回复后请求 `high`，以第一轮载荷中的项数和两轮实际出现的可复用顶层字段数为分母。源码位置为 `@earendil-works/pi-ai/dist/api/openai-codex-responses.js:402`、`openai-responses-shared.js:173`、`:328`、`:356` 和 `openai-responses.js:288`。

| 适配器 | 内置改写 | 相同前缀 | 修复前字段相同 | 修复后字段相同 |
| --- | --- | ---: | ---: | ---: |
| Codex Responses | 关闭 | 1/1 | 4/4 | 4/4 |
| Codex Responses | 开启 | 1/1 | 3/4 | 4/4 |
| 标准 Responses | 关闭 | 2/2 | 2/2 | 2/2 |
| 标准 Responses | 开启 | 2/2 | 2/2 | 2/2 |

Codex Responses 开启改写时，旧代码把第二轮顶层 `reasoning.effort` 改成了 `high`。修复后两轮顶层均为 `low`，`high` 在第二轮的 `input` 中，收到回复后位于该回复前。计数只反映客户端发送的字段和项，服务端如何使用它们取决于其缓存实现。

### Pi 1.5.0 的界面设置

从快照匹配中排除下列设置。表中路径相对 Pi 1.5.0 的 `dist/`，第二列行号都在 `core/settings-manager.js`，`interactive-mode.js` 位于 `modes/interactive/`。

| 设置 | Getter 行号 | 读取位置及用途 |
| --- | --- | --- |
| `autocompleteMaxVisible`、`editorPaddingX`、`externalEditor`、`doubleEscapeAction` | 1124、1108、750、1082 | `interactive-mode.js:401`、`:2285`、`:2484`，编辑器、外部编辑命令和按键动作 |
| `collapseChangelog`、`lastChangelogVersion`、`extensionChangelogVersions`、`quietStartup` | 814、515、523、780 | `interactive-mode.js:577`、`:1013`、`:1050`、`:1129`，启动与更新日志显示 |
| `fullscreenCopyOnSelect`、`fullscreenExitOutput`、`fullscreenScrollbar`、`fullscreenWheelScrollLines`、`tuiMode` | 1025、1006、1016、1033、998 | `interactive-mode.js:366`、`:383`、`:703`、`:6018`，渲染器、滚动和退出画面 |
| `hideThinkingBlock`、`outputPad`、`showCacheMissNotices`、`showHardwareCursor`、`treeFilterMode` | 744、1116、747、1100、1090 | `interactive-mode.js:379`、`:417`、`:3402`、`:4712`，消息显示、间距、缓存通知、光标和会话树筛选 |
| `markdown`、`warnings` | 1132、1135、1145 | `interactive-mode.js:299`、`:1101`、`:4451`，Mermaid 渲染、代码缩进和 Anthropic 用量提示 |
| `terminal` | 935、944、955、970、987 | `interactive-mode.js:365`、`:387`、`:2813`、`:2905`，终端能力、清屏、进度和图片显示。`cli/startup-ui.js:57`、`main.js:716` 设置终端能力，`core/resource-loader.js:701` 用它加载主题 |
| `theme` | 577、583 | `modes/interactive/theme/theme-controller.js:132`、`core/agent-session.js:3560`，交互界面和 HTML 导出样式 |

`terminal.showImages` 控制终端显示，`images.blockImages` 控制发给模型的图片，见 `core/sdk.js:161`。表外及未知设置继续参与匹配。其他扩展根据界面设置改写请求时，快照仍受钩子顺序限制。

## 2026-10-09 请求复用与主题切换

完整前缀修复前，22 项定向测试中有 6 项失败。主题切换的两项回归在修复前均失败。修复后仅改主题再直接压缩，工具声明和已有 input 前缀仍与普通请求一致。当时使用 Pi 1.0.4，完整测试共 645 项，644 通过、1 项因 Windows 符号链接权限跳过。

## 2026-10-09 检查点投影与加载顺序

`tests/checkpoint-load-order.test.ts` 有 6 项真实会话测试：2 种 Responses API × 3 类 `context` 变换（改写 user 文本、删除 assistant 消息、在压缩摘要后插入临时注释），每项分别让变换钩子在本扩展之前和之后加载。测试要求两种顺序都只重放一次检查点，不发送私有 marker 或回退摘要，V2 请求保留普通请求的 input 前缀；归一化 fixture 工作目录后，两种顺序生成的普通请求和 V2 请求 input 必须完全一致。修复前这些用例以 todo 提交（`ea79dbf`），变换钩子先加载时 6 项全部失败。临时诊断还发现，改写 user 文本的钩子即使在本扩展之后加载，也会改掉 marker，使恢复提示直接发给模型。

修复后本扩展不在 `context` 阶段改动消息，6 项全部通过。原先断言“前置钩子改写保留消息就不重放”的 2 项集成测试和 1 项模型切换测试，改为其他扩展删除压缩摘要的场景：普通请求继续发送且不建立快照，V2 从会话历史重建，只重放一次旧检查点。新增单元测试覆盖请求投影的精确路径、来源对应、缺少摘要、来源歧义和会话历史不符，以及 wire marker 被加前缀或与其他内容合并时只替换 marker 本身。

`npm run typecheck`、`npm test`、`npm run pack:check` 均通过；完整测试共 645 项，644 通过、1 项因 Windows 符号链接权限跳过。网络响应为模拟 SSE，不测量线上缓存命中率。Pi 没有处理器优先级接口，之后执行的 `context_with_system` 处理器仍会看到 marker，之后执行的 `before_provider_request` 钩子对请求体的修改仍不进入快照。

## 2026-10-09 缓存前缀笛卡尔积测试

将 `tests/context-projection.test.ts` 的 16 项投影测试扩展为完整的五维笛卡尔积：2 种 Responses API × 2 种上下文钩子顺序 × 4 种变换（重排、插入、过滤、改写）× 2 种图片读取设置 × 2 种请求路径（一次成功、503 后重试），共 64 个组合。每个组合连续压缩两次，覆盖首次压缩与已有检查点，共 128 次压缩场景、192 次 V2 请求。每轮最后一条用户消息实际附带图片；重试场景的首个 V2 请求返回结构化暂时错误，并用 1ms 重试提示限制等待。

每个组合验证普通请求的完整 input 前缀与缓存参数在 V2 中保持一致、图片按设置保留或阻止、新增回复与触发项不重复，以及已有检查点只重放一次。重试组合还比较两次发送的完整请求体，并检查每次请求均携带 V2 功能头。图片样本与原检查点图片测试共用 `tests/helpers.ts` 中的 fixture。

Pi 1.0.4 上 64 个组合全部通过；加上原有 6 项边界检查，该文件共 70 项全部通过，耗时约 9.9 秒。在隔离目录使用已安装的 Pi 1.1.0 复跑同一份编译后的测试，70 项全部通过。`npm ci --ignore-scripts`、`npm run typecheck`、`npm test`、`npm run pack:check` 均通过；完整测试共 635 项，634 通过、1 项因 Windows 符号链接权限跳过。

复跑命令为 `npx tsc --project tsconfig.json`，随后执行 `node --test dist/tests/context-projection.test.js`。本轮只扩展测试与验证记录，没有修改插件运行代码。网络响应为模拟 SSE，结果验证这五个维度的交互，不覆盖其他维度的全部组合，也不测量线上缓存命中率。

## 2026-10-09 上下文投影与源历史绑定

新增 `tests/context-projection.test.ts` 的 22 项真实会话测试，不依赖第三方插件。16 项覆盖两种 Responses API、上下文钩子在压缩插件前后两种顺序，以及重排、插入、过滤和改写四类变换。变换作用于未被检查点替换的消息；每项连续压缩两次，验证已有 input 前缀和缓存字段保持一致，新增回复只出现一次，检查点和触发项各重放一次。4 项验证临时消息在普通请求后持久化不会重复发送。另 2 项验证前置钩子改写检查点保留消息时，普通请求仍跳过加密历史，并且该请求不会成为 V2 的复用快照。

快照单元测试新增 18 项，覆盖源提示词、模型与后端在捕获期间改变，请求准备和重试期间追加或编辑源历史，以及重复消息与临时消息持久化的区分。旧有“请求包含临时消息就拒绝复用”的预期改为：源历史保持不变时复用真实前缀；新尾部与临时投影内容重合时拒绝复用。

将同一份编译后的 22 项集成测试放入修复前 `58fbcde` 的独立工作树，使用相同 Pi 1.0.4 依赖，10 项失败：8 项前置上下文变换破坏前缀，2 项临时内容后持久化重复发送。当前 22 项全部通过。保持项目依赖不变，在隔离目录链接已安装的 Pi 1.1.0 运行这 22 项，也全部通过。另用安装的 Goal 合同协调函数作本地诊断，两个 API、有无旧检查点、两种钩子顺序共 8 个场景，在 Pi 1.1.0 上均保留完整 input 前缀；该诊断不进入插件运行代码和测试依赖。

`npm ci --ignore-scripts`、`npm run typecheck`、`npm test`、`npm run pack:check` 均通过；完整测试共 587 项，586 通过、1 项因 Windows 符号链接权限跳过。定向集成检查可运行 `npx tsc && node --test dist/tests/context-projection.test.js`。所有 provider 响应均为模拟 SSE；此结果验证前缀一致性，不代表已验证线上缓存命中恢复。

此修改解决 `context` 投影造成的快照失效，不提供 Pi 尚未暴露的最终 payload 观察点。之后执行的 `before_provider_request` 钩子仍可改变实际请求，检查点保留消息的投影约束也仍然生效。

## 压缩期间切换模型的验证

压缩按开始时捕获的模型、请求体与后端完成，途中选择其他模型不再取消或丢弃结果。Pi 1.0.4 的 `AgentSession.compact()` 同样在开始时读取模型，安装前检查取消信号而不比较当前模型。会话变化和取消信号仍会终止本插件的压缩；重试认证解析出的后端漂移也仍被拒绝。

两种 Responses API 分别覆盖准备请求、发送请求、第二次重试准备和收到完成响应四个阶段，再区分同后端与不同后端，共 16 项真实会话测试。每项与未切换的独立运行比较请求次数、地址和完整请求体，仅归一化 fixture 工作目录；缓存键由相同的请求扩展固定。检查点始终绑定开始时模型，用户选择的新模型保持不变，普通请求前缀和 prompt_cache_* 字段继续复用。

另有 4 项测试验证安装后的后端提示：同后端和未切换不提示，不同后端与无模型提示，同一检查点不重复提示，不同检查点独立计数。12 项取消测试覆盖认证、准备前后、发送、响应和重试阶段的会话变化与 abort；已有晚到响应和文字回退会话变化测试继续通过。新增两项配置文字回退测试确认换模型后仍使用配置的摘要模型完成，一项确认中途 abort 丢弃摘要。

将当前两份编译后的测试用于修复前 `2b593f0`，使用相同 Pi 1.0.4 依赖，22 项切换与警告场景中 21 项失败，只有未切换场景通过；当前全部通过。更新原有两项取消预期后，全套从 514 项变为 547 项，546 通过、1 项因 Windows 符号链接权限跳过。`npm ci --ignore-scripts`、`npm run typecheck`、`npm test`、`npm run pack:check` 均通过。网络响应仍为模拟 SSE，这些结果验证请求与安装行为，不测量线上缓存命中率。

## Pi 1.0.4 运行结束后的快照验证

Pi 的 `AgentSession._runAgentPrompt()` 在 `finally` 中先清除 `_runSystemPromptOptions`，再发出 `agent_settled`；此时 `ctx.getSystemPrompt()` 返回基础提示词。扩展在 `before_agent_start` 修改 `systemPromptOptions.sections` 时，本轮提示词已写入会话系统消息，并不产生 forced-prompt override。仅匹配观察时提示词会在运行结束后丢弃仍可复用的请求快照。

新增 36 项测试。单元测试验证基础提示词在 settle 前不匹配、settle 后复用前缀与字段；别名每份快照只记录一次，新 provider 请求清除旧别名。思考等级、启用工具、工具定义、transport、图片读取、thinkingBudgets 或未知设置变化，在 settle 和复用两个阶段均拒绝匹配；其他会话、模型或后端的 settle 不能建立别名。21 个界面设置分别验证添加、移除及 settle 后的匹配。

两项真实 Pi 会话测试分别使用 `openai-responses` 和 `openai-codex-responses`。扩展连续三轮修改结构化提示词，确认持久化提示词等于请求时有效提示词、结束后恢复基础提示词，然后手动压缩，检查完整 input 前缀、instructions、tools、reasoning、text、prompt_cache_* 和 service_tier 一致。网络边界仍使用模拟 SSE。原有 forced-prompt 和 theme 场景继续通过。

在独立工作树中编译修复前的 `6eb2ccd`，使用同一套 Pi 1.0.4 依赖和新增会话测试，两项均失败：Responses 的 instructions 为 undefined，Codex Responses 使用会话提示词，都没有复用普通请求的 `fixture-wire-instructions`。修复后两项均通过。旧版断言停在 instructions，因此该对照不单独证明旧版每个字段或前缀都发生了变化。

`npm ci --ignore-scripts`、`npm run typecheck`、`npm test` 和 `npm run pack:check` 均通过。安装后的四个 Pi 开发依赖均为 1.0.4，peer 范围保持 `>=0.99.1`。原有 478 项测试在补齐 remote fixture 的必填 `systemPrompt` 后全部符合预期，无需放宽行为断言。历史耗时与测试数保留在下文。

### 界面设置排除依据

核对 Pi 0.99.1 与 1.0.4 发布包的 `dist/core/settings-manager.js` getter 和调用位置；以下字段用于显示、交互或导出样式，不构造 provider 输入。1.0.4 的主要读取位置如下，路径均相对 Pi 包。

| 设置 | 读取位置及用途 |
| --- | --- |
| `autocompleteMaxVisible`、`editorPaddingX`、`externalEditor`、`doubleEscapeAction` | `dist/modes/interactive/interactive-mode.js`：编辑器、外部编辑命令和按键动作 |
| `collapseChangelog`、`lastChangelogVersion`、`quietStartup` | 同文件：启动输出与更新日志显示 |
| `fullscreenCopyOnSelect`、`fullscreenExitOutput`、`fullscreenScrollbar`、`fullscreenWheelScrollLines`、`tuiMode` | 同文件：渲染器初始化、滚动与退出画面 |
| `hideThinkingBlock`、`outputPad`、`showCacheMissNotices`、`showHardwareCursor`、`treeFilterMode` | 同文件：消息显示、间距、缓存通知、光标和会话树筛选 |
| `markdown`、`warnings` | 同文件：代码块缩进、Mermaid 渲染和 Anthropic 额外用量确认 |
| `terminal` | 同文件及 `dist/cli/startup-ui.js`、`dist/main.js`：终端图片、颜色、链接、进度与清屏；`dist/core/resource-loader.js` 只用终端颜色能力构造主题 |
| `theme` | 交互界面与 `dist/core/agent-session.js` 的 HTML 导出样式 |

`terminal.showImages` 控制终端显示；`images.blockImages` 控制发往模型的图片，两者分别测试。排除表以外的设置，包括未知键，仍参与匹配。这里描述 Pi 自身读取方式；其他扩展若根据界面设置改写请求，仍受前述钩子可见范围限制。

## 2026-10-02 历史记录

验证日期：2026-10-02。修改前基线为 `6016078`，最终业务代码和测试为 `bc5ed5d`。两次计时开始时工作区均无未提交修改。

## 测试范围

新增的 [会话集成测试](../../tests/session-integration.test.ts) 通过 Pi 的 `createAgentSession()`、扩展加载器、会话文件和真实 provider 序列化器运行。覆盖 `openai-responses` 与 `openai-codex-responses`：普通对话、首次 V2 压缩、压缩后继续对话、关闭并重新打开会话、再次压缩，以及继续使用第二次压缩结果。

这些新增会话请求统一使用 `gpt-6.1-sol`。测试在网络边界注入模拟 SSE 响应，不调用线上模型，不使用真实凭据。记录的耗时反映本地验证成本，不能据此推断模型延迟、摘要质量、缓存命中率或费用变化。

请求复用测试让另一个扩展修改普通请求的指令、思考参数、缓存键、缓存保留时间、服务等级和文本详细程度，并通过 Pi 的工具声明隐藏机制隐藏一个内部工具。压缩请求必须保留这些已观察到的字段，以及普通请求的完整历史前缀。上一次请求的 `previous_response_id` 和输出上限不会被照搬。

会话、模型、服务地址、历史前缀、系统提示词、工具定义、思考等级或设置改变时，单元测试检查旧快照失效。集成测试另外检查思考等级和启用工具变化后的实际请求。快照只能观察本扩展的 `before_provider_request` 钩子执行时已经形成的请求，无法捕获之后运行的扩展对请求的修改。

恢复兼容测试使用保存过的旧版摘要作为输入，重新打开真实 Pi 会话并检查压缩历史仍会发送给 provider。新提示引用当前包 `@criogaid/pi-codex-compaction`；旧版摘要的精确识别继续保留，不改写用户已有会话。

文案清理删除了 3 个只固定菜单名称和说明文字的测试。其余相关断言改为检查配置写入、错误分类、菜单交互、图片占位合并、截断后保留内容和省略数量。协议字段、历史摘要输入兼容、敏感信息保护仍有测试。测试总数从基线的 352 项变为 360 项：新增 11 项，删除 3 项。

## 修改前后请求对比

在独立工作树中检出 `21dd066`，复制新增的会话测试和公共测试夹具，编译后执行同一组请求对比。该版本已有真实会话测试，尚未实现实际请求字段复用。当时的 5 项会话测试中，生命周期和设置变更共 3 项通过，两种 API 的请求复用测试均失败。

| 检查 | 复用实现前 | 最终实现 |
| --- | --- | --- |
| OpenAI Responses 的指令 | 压缩请求缺少普通请求的 `fixture-wire-instructions` | 相同 |
| Codex Responses 的指令 | 压缩请求退回会话系统提示词 | 相同 |
| 工具、思考参数、缓存字段、服务等级、文本参数 | 指令断言先失败，未据此判定后续断言 | 全部通过 |
| 普通请求的完整历史前缀 | 指令断言先失败，未据此判定后续断言 | 全部通过 |
| 不复用旧响应 ID 和旧输出上限 | 指令断言先失败，未据此判定后续断言 | 全部通过 |

最终会话测试共 6 项，全部通过。测试中的缓存键和指令是人工输入数据，用于检查字段是否被正确传递。

## 三轮完整验证耗时

环境：Windows `10.0.26100` x64，Intel Core i9-12900KS，24 个逻辑处理器；Node `v26.10.0`，npm `11.19.1`，Pi `0.99.1`，TypeScript `7.0.2`。两组测量使用相同已安装依赖，没有重新安装依赖或主动清理系统缓存。

每轮依次启动 `npm run typecheck`、`npm test`、`npm run pack:check`，通过 `performance.now()` 记录每个子进程从启动到结束的墙钟耗时，四舍五入到毫秒。`npm test` 和 `pack:check` 均包含 TypeScript 编译。下表的合计是三个命令耗时之和。

| 版本 | 轮次 | typecheck | npm test | pack:check | 合计 | 结果 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 修改前 `6016078` | 1 | 423 ms | 5936 ms | 2273 ms | 8632 ms | 全部通过，352 项测试 |
| 修改前 `6016078` | 2 | 496 ms | 6391 ms | 2503 ms | 9390 ms | 全部通过，352 项测试 |
| 修改前 `6016078` | 3 | 467 ms | 6224 ms | 2315 ms | 9006 ms | 全部通过，352 项测试 |
| 修改后 `bc5ed5d` | 1 | 452 ms | 6308 ms | 2313 ms | 9073 ms | 全部通过，360 项测试 |
| 修改后 `bc5ed5d` | 2 | 475 ms | 6173 ms | 2315 ms | 8963 ms | 全部通过，360 项测试 |
| 修改后 `bc5ed5d` | 3 | 466 ms | 6308 ms | 2271 ms | 9045 ms | 全部通过，360 项测试 |

每次 `pack:check` 的 2 项检查均通过，确认 npm 包包含运行模块、排除测试及构建产物，并能由 Pi 加载声明的源码入口。上述六轮没有失败、取消或跳过的测试；最终 `git diff --check` 也通过。

整轮合计的中位数从 9006 ms 变为 9045 ms，增加 39 ms，约 0.43%。`npm test` 的中位数从 6224 ms 变为 6308 ms。样本只有三轮，且测试内容有增减，这些数字仅作为此次验证记录。

## 复跑

在目标提交安装依赖后执行：

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run pack:check
```

重复后三条命令三次可复跑完整验证。`npm test` 编译后，也可单独执行会话集成测试：

```sh
node --test dist/tests/session-integration.test.js
```

本地原始计时记录保存在被 Git 忽略的 `dist/request-reuse-baseline.json`、`dist/request-reuse-after.json` 及相应每轮日志中；本文件保存可随仓库查阅的环境、版本、方法和全部测量结果。
