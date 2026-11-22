# 架构与模块契约

## 设计原则

1. **小内核。** 内核只有循环、契约和配置；其余都是模块，通过工厂函数在 `src/app.ts` 组装。
2. **线性循环。** 一个回合 = 追加用户输入 → 反复「请求模型 → 执行工具」→ 模型不再调用工具时结束。不用图、不用状态机。
3. **工具从少开始。** 只有 `read` `write` `edit` `grep` `glob` `bash`。新增工具需要真实失败案例支撑。
4. **追加式日志是唯一事实来源。** 发给模型的内容必须能从会话日志重建（`projectMessages`）。
5. **安全默认开启且失败即拒绝。** 权限规则是数据；硬性底线任何模式都不可绕过；沙箱不可用时拒绝执行而不是裸跑。
6. **仓库内容不可信。** 项目级配置不能放宽安全设置；记住的授权存放在项目目录之外。

## 目录与依赖方向

```
src/core/         契约、循环、配置、投影（内核）
src/app.ts        组装根：唯一把模块连起来的地方
src/llm/          模型适配
src/tools/fs/     文件工具
src/tools/bash/   bash 与沙箱
src/permissions/  权限
src/session/      会话日志与压缩
src/context/      AGENTS.md、skills、系统提示
src/cli/          命令行界面
src/testing/      测试用内存替身
```

模块只依赖 `src/core` 和自己的目录，互不引用。只有 `src/cli` 可以引用 `src/app.ts`。

## 内核契约

所有类型定义在 [`src/core/types.ts`](../src/core/types.ts)，配置在 [`src/core/config.ts`](../src/core/config.ts)。要点：

| 契约                           | 实现方               | 说明                                                               |
| ------------------------------ | -------------------- | ------------------------------------------------------------------ |
| `LLMProvider`                  | llm                  | 一次模型请求，流式增量经 `onDelta` 回调，返回完整消息和用量        |
| `Tool`（用 `defineTool` 构造） | tools/fs、tools/bash | `parse` 校验参数 → `permissions` 声明将要访问什么 → `execute` 执行 |
| `PermissionEngine`             | permissions          | 同步 `evaluate` 给出 allow/ask/deny；`remember` 记住用户回答       |
| `Approver`                     | cli                  | 仅在 `ask` 时被调用，向用户要答复                                  |
| `SessionStore` / `Session`     | session              | 追加式事件日志；`messages()` 必须等于 `projectMessages(events())`  |
| `Compactor`                    | session              | `shouldCompact` 轻量判断；`compact` 追加一条 `compaction` 事件     |
| `ContextLoader`                | context              | 生成系统提示；工具访问路径后按需返回嵌套的上下文文件               |
| `AgentEvent`                   | cli 消费             | 循环向界面层发出的流式事件                                         |

### 循环（`src/core/loop.ts`）

`runTurn(deps, session, input, options)`：

1. 上一回合若因进程中断留下没有结果的工具调用，先为它们补上错误结果；然后追加 user 消息。
2. 每一步：检查中止 → `shouldCompact` 为真则压缩 → 用 `session.messages()` 请求模型；遇到 `ContextOverflowError` 压缩一次后重试。
3. 追加 assistant 消息和 usage 事件。没有工具调用则结束（`done` 或 `length`）；既没有文本也没有工具调用时，追加一条 user 提醒消息后再请求一次（每回合一次），仍为空则以 `empty` 结束。响应因输出上限被截断（`length`）而带有工具调用时，这些调用不执行，各返回一条错误结果，让模型缩短后重试。
4. 逐个执行工具调用（顺序执行）：解码 JSON → `tool.parse` → `tool.permissions` → 对每个请求 `evaluate`（`ask` 时问 `Approver`，带 `remember` 则调用 `permissions.remember`）→ `tool.execute` → 对 read/write 请求的路径调用 `context.onPathAccess`，把返回的文本追加到工具结果后面。
5. 触达 `maxSteps`、`maxTurnTokens` 或被中止时结束。

不变量：每个 assistant 工具调用之后恰好有一条对应的 tool 消息——拒绝、失败、中止时也是。工具结果超过 `limits.maxToolResultChars` 时由循环截断（兜底，工具应自己先截断）；`onPathAccess` 返回的文本在截断之后追加，不会被截掉。压缩或请求期间被中止，回合以 `aborted` 结束。非 allow 的权限判定会写入日志。

### 投影（`src/core/projection.ts`）

`projectMessages(events)` 是「模型看到什么」的唯一定义：无压缩时是全部 message 事件；有压缩时是保留区之前的 system 消息 + 最新摘要（作为一条 user 消息）+ `seq >= firstKeptSeq` 的 message 事件。

`firstKeptSeq` 不得指向 tool 消息，也不得把一个 assistant 工具调用和它的 tool 消息拆开。

### 配置（`src/core/config.ts`）

加载顺序：内置默认 ← `~/.wanli/config.yaml`（用户级，可信）← `<项目根>/.wanli/config.yaml`（项目级，不可信）← 命令行覆盖。

项目级文件只能设置 `provider.model/contextWindow/maxOutputTokens/temperature`、`limits`、`compaction`、`bash`，以及 `ask`/`deny` 规则；其余键被忽略并给出警告。未知键、类型错误直接报错。

路径（`Paths`）：`home` = `$WANLI_HOME` 或 `~/.wanli`；`projectRoot` = 最近的含 `.git` 的祖先目录，否则 cwd；`projectStateDir` = `<home>/projects/<哈希>`；`sessionsDir` = `<home>/sessions`。

## 模块规格

每个模块的工厂签名已在各自 `index.ts` 中给出（当前为抛 `NotImplementedError` 的桩）。实现时保持签名兼容。

### llm

`createProvider(options): LLMProvider` —— OpenAI 兼容的 `/chat/completions`。

- 始终流式请求（`stream: true`，并请求 usage）；按 `index` 组装工具调用增量；缺失的工具调用 id 自行生成。
- 消息映射：`toolCalls` ↔ `tool_calls`，`toolCallId` ↔ `tool_call_id`。`reasoning`（如 DeepSeek 的 `reasoning_content`）要采集并经 `onDelta` 发出；是否回传给模型按目标接口的现行文档决定，不改内核类型。带工具调用或带文本的 assistant 消息回传 `reasoning_content`；既无文本也无工具调用的 assistant 消息不回传（有的网关对这种消息返回 HTTP 400）。
- 用量：`inputTokens` 为含缓存的提示 token 总数；`cachedInputTokens` 兼容 OpenAI（`prompt_tokens_details.cached_tokens`）和 DeepSeek（`prompt_cache_hit_tokens`）两种字段。流里没有 usage 时用 `estimateTokens` 估算。
- 重试：网络错误、408、429、5xx，指数退避加抖动，遵守 `Retry-After`，最多 `maxRetries` 次。只在尚未发出任何增量时重试；已发出增量后中断则抛 `ProviderError`（`retryable: true`）。
- 上下文溢出（错误码或错误信息可识别时）抛 `ContextOverflowError`；其他失败抛 `ProviderError`，带 HTTP 状态码，错误信息里不得包含 API key。
- API key 从 `env[config.apiKeyEnv]` 读取；缺失时在第一次 `chat()` 抛 `HarnessError('missing_api_key')`，说明要设置哪个环境变量。
- `requestTimeoutMs` 与调用方的 `signal` 合并；中止后立即 reject。
- `finishReason` 归一到 `stop | tool_calls | length | content_filter`。
- 测试：注入 `fetch`，用构造的 SSE 流覆盖分片边界、工具调用拼接、重试、溢出、中止。不访问真实网络。

### tools/fs

`createFsTools(options): Tool[]` —— 返回 `read` `write` `edit` `grep` `glob`。

共同要求：

- 相对路径按 `ctx.cwd` 解析，支持 `~`。`permissions()` 返回的路径必须是绝对路径，并解析已存在部分的符号链接（防止经符号链接逃出项目被权限引擎漏判）。
- 输出自行截断并说明如何取得剩余内容；错误信息告诉模型下一步怎么做。
- 写入要原子（临时文件 + rename），保留文件权限位、换行风格（CRLF）和 BOM。

各工具：

- **read**：`path`、`offset`（1 起始行号）、`limit`。输出带行号；默认最多 2000 行，超长行截断；二进制文件、目录给出明确错误。
- **write**：`path`、`content`。自动创建父目录。覆盖已有文件前要求本会话读过该文件，且读后文件未被外部修改，否则报错要求先 `read`。权限请求带 `preview`（统一 diff，截断）。
- **edit**：`path`、`old_string`、`new_string`、`replace_all`。精确子串匹配；默认要求唯一匹配，否则报出匹配次数。精确匹配失败时做模糊兜底（行尾空白、缩进、换行符、弯引号归一），仅当恰好一个候选时采用。同样执行「先读后改」和过期检测。0 匹配时给出最接近的片段。返回改动处的简短 diff。不使用行号定位。
- **grep**：`pattern`（正则）、`path`、`glob`、`output_mode`（`content` | `files_with_matches` | `count`）、大小写、上下文行数、结果上限。优先调用 `rg`，不可用时用 JS 实现；遵守 `.gitignore`。
- **glob**：`pattern`、`path`。按修改时间倒序，结果有上限，遵守 `.gitignore`。

「本会话读过哪些文件」的状态保存在工具实例内，按 `ctx.sessionId` 区分。

- grep 和 glob 只为搜索根目录声明权限请求；执行中发现的每个文件再用 `ctx.decide` 询问权限引擎，只返回判定为 allow 的，其余不返回，并在结果里说明略过了几个。循环把这次调用里由人批准的请求（当场批准或记住的答案）一并交给引擎：人批准了一个目录，只回答了引擎针对这个目录问的那一个问题，所以目录下因同一原因需要审批的文件算已批准；原因不同的仍需单独审批，例如项目外目录下的 `.env`、另有 ask 规则的子目录、指向目录之外的符号链接。

### tools/bash

`createBashTool(options): Tool`、`sandboxStatus(options): Promise<SandboxStatus>`。

- 参数：`command`、`timeout_ms`（默认 `bash.defaultTimeoutMs`，上限 `bash.maxTimeoutMs`）、`description`。
- 在 `ctx.cwd` 下用 `bash -c` 非交互执行，stdin 关闭。环境变量来自 `options.env`，去掉 `options.hiddenEnv` 列出的变量。
- 输出：stdout 和 stderr 按到达顺序合并，报告退出码；超过 `bash.maxOutputChars` 时保留头尾并把完整输出写入临时文件，在结果里给出路径。
- 超时和中止信号都要杀掉整个进程组（先 SIGTERM 后 SIGKILL），不留孤儿进程。
- `permissions()` 返回一条 `{ kind: 'exec', command, cwd }`。
- 沙箱（Linux，bubblewrap）：
  - `workspace-write`：文件系统只读挂载，只有 `projectRoot`、`sandbox.writableRoots` 和私有 `/tmp` 可写；`<projectRoot>/.wanli` 保持只读；harness 的 `home` 目录不可写；`<projectRoot>/.git/hooks` 和 `<projectRoot>/.git/config` 只读（它们会让 git 之后在沙箱外执行命令，且不出现在 diff 里），提交、分支、暂存区仍可写。
  - `read-only`：只有私有 `/tmp` 可写。
  - `sandbox.network` 为 false 时断网（`--unshare-net`）。
  - 隔离 PID 命名空间，父进程退出时一并结束。
  - `off`：不加沙箱。
- **失败即拒绝**：`mode` 不是 `off` 而沙箱无法启用（未安装、内核禁用用户命名空间、非 Linux）时，每次调用返回错误并说明原因和处理办法，绝不裸跑。`sandboxStatus` 用一次真实探测给出状态。
- v1 不做后台进程和持久 shell。
- 测试：用真实 bash；沙箱测试验证项目外写入被拒、断网生效、`.wanli` 只读、超时杀进程组。沙箱不可用的环境里跳过沙箱用例，但「失败即拒绝」的路径必须有不依赖 bwrap 的测试。

### permissions

`createPermissionEngine(options): Promise<PermissionEngine>`。

判定顺序：

1. **硬性底线**（`hardFloor: true`，任何模式、规则、记住的回答都不能覆盖），以数据表形式集中定义：
   - 写入 harness `home`、`<projectRoot>/.wanli/`；
   - 写入 git 钩子和仓库 git 配置（`.git/hooks/**`、`.git/config`，子模块的 `.git/modules/**` 下同样）；
   - 读写私钥等凭据文件（如 `~/.ssh/id_*`）；
   - 灾难性命令（如 `rm -rf /`、`rm -rf ~`、`mkfs`、写裸块设备、fork 炸弹）。
2. 之后按「最后匹配生效」叠加三层：模式默认值 → 配置规则（`config.rules`，按顺序）→ 记住的回答。

模式默认值：

| 请求                     | `default` | `accept-edits` | `read-only` | `yolo` |
| ------------------------ | --------- | -------------- | ----------- | ------ |
| 读项目内                 | allow     | allow          | allow       | allow  |
| 读项目外                 | ask       | ask            | ask         | allow  |
| 读敏感文件（`.env*` 等） | ask       | ask            | ask         | allow  |
| 写项目内                 | ask       | allow          | deny        | allow  |
| 写项目外                 | ask       | ask            | deny        | allow  |
| 执行已知只读命令         | allow     | allow          | allow       | allow  |
| 执行其他命令             | ask       | ask            | deny        | allow  |

- 规则的 `match` 是 glob：对 read/write 匹配绝对路径（支持 `~` 和相对项目根的写法），对 exec 匹配命令行。`kind`、`tool` 为可选过滤条件。
- 复合命令（`&&`、`||`、`;`、`|`、子 shell、`$()`、反引号）：`allow` 要求每个简单命令段都被允许；`deny` 和硬性底线只要任一段命中就生效。解析没有把握时不视为 allow。
- 「已知只读命令」是保守的内置清单（如 `ls`、`cat`、`git status`、`git diff`），带重定向或不确定参数时不算。
- 已知只读命令点名的文件同时按「读」判定一次（和重定向的文件一样），取两者中更严的：读规则 deny 的文件 `cat` 也读不了，要审批的会提示；批准并记住时，被问到的文件一并记为可读。
- `remember`：`session` 只存内存；`project` 写入 `rememberedRulesFile`（YAML，原子写入，权限 0600）。泛化方式（精确命令还是前缀）在实现里定清楚并写进测试。对硬性底线调用 `remember` 不产生任何效果。
- `evaluate` 必须同步、无副作用；`reason` 要让用户和模型都看得懂是哪条规则。
- 测试：表驱动，覆盖每种模式 × 请求类别、规则顺序、复合命令、符号链接和 `..` 路径、底线不可覆盖、持久化往返。

### session

`createSessionStore(options): SessionStore`、`createCompactor(options): Compactor`。

会话存储：

- 每个会话一个 JSONL 文件：首行是带格式版本号和 `SessionMeta` 的头，其后每行一个 `SessionEvent`。未知版本直接报错。
- `append` 串行、持久（写完才 resolve），`seq` 从 1 单调递增。文件权限 0600，目录 0700。
- `open` 容忍崩溃留下的不完整末行（丢弃）；其他损坏行报错并指出行号。
- 会话 id 按时间可排序且带随机后缀。`list` 只读头部，最新在前。
- `fork` 复制 `seq <= uptoSeq` 的事件到新会话并记录 `parentId`；切点不得落在一个 assistant 工具调用和它的 tool 消息之间。
- `messages()` 直接用 `projectMessages(events())`。

压缩：

- `shouldCompact`：有 `lastUsage` 时用真实 token 数，否则用 `estimateTokens`；超过 `thresholdRatio × contextWindow` 为真。
- `compact`：选出 `firstKeptSeq`，使保留的尾部约 `keepRecentTokens`，并满足投影一节的切分约束；可压缩内容太少时返回 `undefined`。
- 摘要是增量的：把上一次摘要和其后新增的消息交给模型合并，不重读已摘要过的历史。摘要提示要求结构化输出（目标、约束、进展、关键决定、涉及文件、下一步）。
- 送去摘要的工具结果要截断；摘要请求本身溢出时要能降级（分段或进一步截断）。
- 摘要请求不带工具；其用量也记入日志。

### context

`createContextLoader(options): ContextLoader`。

- `systemPrompt`：固定部分保持精简（目标 1000 token 以内），包括行为准则和通用的工具使用指引（各工具的说明在工具定义里，不在这里重复）；环境信息（cwd、平台、日期到天、模型名）；上下文文件；skills 索引。
- 上下文文件：`<home>/AGENTS.md`，然后是项目根到 cwd 路径上每一级的 `AGENTS.md`，各自标注来源路径；单个文件有大小上限，超出时截断并注明。
- Skills：扫描 `<home>/skills/*/SKILL.md`、`<projectRoot>/.wanli/skills/*/SKILL.md`、`<projectRoot>/.agents/skills/*/SKILL.md`；读取 YAML frontmatter 的 `name` 和 `description`；重名时项目级覆盖用户级。系统提示里只放名称、描述和 `SKILL.md` 的绝对路径，由模型在需要时用 `read` 读取全文。格式不合法的 skill 跳过，并通过加载器上的额外方法报告警告。
- `onPathAccess(absPath)`：对项目根到该路径所在目录之间、尚未提供给模型的 `AGENTS.md`，返回带来源标注的文本；每个文件在一个加载器实例里最多提供一次（系统提示里已包含的也算）；项目外路径返回 `undefined`。
- 测试：用临时目录覆盖层级顺序、去重、截断、skill 解析和覆盖、非法 frontmatter。

### cli

`main(argv, io?): Promise<number>` —— 第二个可选参数用于测试注入（输入输出流、`createApp`）。

- 交互模式（默认）：readline；流式显示模型输出；工具调用显示为一行（名称、关键参数、耗时、是否出错）；审批提示支持「本次允许 / 本会话总是允许 / 本项目总是允许 / 拒绝 / 拒绝并附说明」，写入类请求显示 `preview`。
- Ctrl-C：回合进行中则中止该回合；空闲时连按两次退出。
- 斜杠命令：`/help` `/new` `/resume [id]` `/compact` `/status` `/exit`。
- 无界面模式：`-p <prompt>`（或从 stdin 读取）；最终文本写 stdout，过程写 stderr；`--json` 时 stdout 每行一个 `AgentEvent`。此模式下 `ask` 一律拒绝并说明原因。
- 选项：`--continue`（当前目录最近的会话）、`--resume <id>`、`--model`、`--mode`、`--sandbox`、`--cwd`、`--version`、`--help`。
- 启动时显示模型、目录、权限模式、沙箱状态（未生效时醒目警告）和配置警告。
- 退出码：0 完成，1 出错，2 用法错误，130 被中止。
- 不引入 TUI 框架；颜色遵守 `NO_COLOR` 和非 TTY。
- 测试：注入假的 `App`（其他模块在并行开发中，不能依赖它们的实现）和内存输入输出。

## 已知限制

- **一个会话只能有一个写入者。** 追加前会比对文件大小，另一个进程写过就报 `session_conflict`；但比对和写入之间没有锁，两个进程在同一瞬间追加仍可能写出重复的 `seq`。不要同时在两个进程里续同一个会话。
- **压缩的中间摘要不落日志。** 历史太长时摘要分多段生成，前一段的摘要会作为后一段请求的输入，日志里只有最终摘要（`compaction` 事件）和每次请求的 `usage`。主对话的每条模型输入仍可从日志重建，摘要请求不行。
- **文件工具的路径检查和打开文件之间仍有极短的空档。** 执行时会重新解析路径，和循环授权的请求（`ctx.granted`）比对，不一致且权限引擎不直接放行就拒绝；但比对之后、打开文件之前再把路径换成符号链接仍会被跟过去。只有能同时在项目里跑命令的一方才能利用，而 bash 默认在沙箱里。
- **只执行结构化的工具调用。** 有的模型或网关把工具调用写进推理文本或正文，而不是 `tool_calls` 字段；这类内容不会被解析执行。回复既无文本也无工具调用时，循环提醒一次，仍为空则回合以 `empty` 结束（无界面模式退出码 1）。这样的模型不适合用来跑任务。
- **读规则只管得到命令行上点名的文件。** `cat`、`head` 这类已知只读命令点名的文件会按读规则判定；通配符展开出来的文件、`grep -r` 之类递归读到的文件，以及 `python -c`、脚本等其他命令读什么都无法分析，只按命令规则判定。
