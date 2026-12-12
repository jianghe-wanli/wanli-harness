# wanli-harness

自研的小内核 agent harness（TypeScript，Node ≥ 22.18）。设计借鉴 Pi、Codex CLI、OpenCode、Hermes、DeepSeek Harness，代码全部自己写。

- 线性 agent loop，6 个工具：`read` `write` `edit` `grep` `glob` `bash`
- JSONL 追加式会话日志，可恢复、可分叉，自动压缩
- allow/ask/deny 规则文件 + 不可绕过的硬性底线，bash 在 Linux 上走 bubblewrap 沙箱，在 macOS 上走 Seatbelt 沙箱
- 分层 `AGENTS.md` + `SKILL.md`
- OpenAI 兼容接口（默认 DeepSeek）

## 使用

需要 Linux 或 macOS、Node ≥ 22.18。Linux 上还要 `bubblewrap` 和 `ripgrep`（`sudo apt-get install -y bubblewrap ripgrep`）；macOS 用系统自带的 `sandbox-exec`，`ripgrep` 可选（`brew install ripgrep`）。

```sh
npm install
npm run build
npm link             # 安装 wanli 命令
```

在 `~/.wanli/config.yaml` 里写上模型接口（任意 OpenAI 兼容接口；不写则用 DeepSeek 和 `DEEPSEEK_API_KEY`）：

```yaml
provider:
  baseUrl: https://example.com/v1 # 不带 /chat/completions
  apiKeyEnv: MY_API_KEY # 存放密钥的环境变量名，密钥本身不写进文件
  model: some-model
```

也可以直接用 Anthropic 或 Gemini 的原生接口（只能写在用户级配置里）：

```yaml
provider:
  api: anthropic # openai（默认）| anthropic | gemini
  model: 模型名
  thinking: medium # 可选：off，或接口接受的思考强度；不写用模型默认
  # thinkingBudgetTokens: 8000 # 可选：按预算计的模型用这个
```

不写 `baseUrl` 和 `apiKeyEnv` 时，`anthropic` 用官方地址和 `ANTHROPIC_API_KEY`，`gemini` 用官方地址和 `GEMINI_API_KEY`。

`apiKeyEnv` 指定的变量，以及 `DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY` 这三个内置变量（不管当前用哪种接口），都不会传给 bash 命令、MCP 服务和钩子，模型发起的命令读不到密钥。代价是你在 harness 里运行的脚本也读不到这几个变量；MCP 服务需要时在它的 `env` 配置里显式写出。

```sh
export MY_API_KEY=...
cd 你的项目
wanli                # 交互模式
wanli -p "任务"       # 单次运行，结果写到 stdout
wanli -c             # 接着这个目录最近的会话继续
```

默认模式下写文件和执行命令需要你批准（`-p` 下无人可问，这类请求会被拒绝，用 `--mode` 调整），bash 在沙箱里运行且不能联网（可以[只放行指定的域名](#让沙箱里的命令访问指定的网站)）；`wanli --help` 列出权限模式和其他选项。

### 在编辑器里用（ACP）

`wanli acp` 把 wanli 作为 [Agent Client Protocol](https://agentclientprotocol.com)（v1）的 agent 跑在标准输入输出上，Zed 等支持 ACP 的编辑器可以直接驱动它。以 Zed 为例，在 `settings.json` 里加：

```json
{
  "agent_servers": {
    "wanli": { "command": "wanli", "args": ["acp"] }
  }
}
```

- 支持：新建、列出、加载（回放历史）、恢复、关闭会话；提示词（文本、文件链接、内嵌的文本资源）；流式输出正文和思考；工具调用及结果（`edit` 带差异，`replace_all` 时每一处改动各一段）；审批（允许一次 / 本会话始终允许 / 本项目始终允许 / 拒绝）；取消；把技能作为斜杠命令。
- 参数同 `wanli serve`：`--model`、`--api`、`--base-url`、`--api-key-env`、`--mode`、`--sandbox`、`--windows-sandbox`。权限模式、沙箱、项目配置的行为与 CLI 完全一样；审批没有得到明确的“允许”一律按拒绝处理。
- 权限模式可以在编辑器里切换（ACP 的 session modes）：`read-only`、`plan`、`default`、`accept-edits`、`yolo`。只能切到不比启动时更宽松的模式：以 `--mode default` 启动就只有 `read-only`、`plan`、`default` 可选，更宽松的不会列出，请求也会被拒绝。`plan` 即 CLI 的计划模式（只读，并让模型先给出计划）。回合进行中不能切换；切换后“本会话始终允许”的回答作废，该会话的后台命令结束。
- 同一个项目里同时打开的几个会话共用“本项目始终允许”的回答：在一个会话里选了，其他会话不再问。
- 模型的 `ask_user` 提问在 ACP 里没有对应的请求：调用立刻失败，模型被告知没人可问（和 `-p` 一样），不会卡住。
- 不做：编辑器传来的 MCP 服务器不会被启动（MCP 只取自用户级配置）；不使用编辑器的 `fs/*`、`terminal/*`；不支持图片和音频；不能在编辑器里切换模型；ACP v2（预览）。

### 在 CI 里运行

`wanli -p` 不需要终端。下面的选项只会收紧配置，不会放宽：

| 选项                    | 作用                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `--json`                | stdout 每行一个事件，最后一行是结果行（见下）                                        |
| `--max-steps <n>`       | 每回合的模型请求数上限；配置里的 `limits.maxSteps` 更低时以配置为准                  |
| `--max-turn-tokens <n>` | 每回合输入加输出 token 的上限；配置里的 `limits.maxTurnTokens` 更低时以配置为准      |
| `--max-cost <金额>`     | 本次运行的费用（含子 agent 和压缩）达到这个数就停止；只用于 `-p`，需要配置 `pricing` |
| `--deny-tool <名字>`    | 拒绝这个工具的所有调用，可重复；任何模式、允许规则都不能放行。名字不存在时拒绝运行   |

限额在一次模型请求结束后检查，所以实际用量可能比限额多出最后一次请求（压缩和子 agent 内部的压缩在完成后才计入）。只是最后一条回复让费用超过 `--max-cost` 时，运行已经完成，退出码仍是 0，stderr 里的提示写「the run completed」而不是「stopping」。子 agent 有自己的回合 token 限额，`--max-turn-tokens` 同样收紧它，但它的用量在 `task` 返回后才计入主回合。`ask` 在 `-p` 下无人可答，一律拒绝。

`--json` 的最后一行：

```json
{
  "type": "result",
  "reason": "done",
  "exitCode": 0,
  "text": "……",
  "sessionId": "……",
  "steps": 2,
  "usage": { "inputTokens": 20, "outputTokens": 10, "cachedInputTokens": 0 },
  "cost": 0.01,
  "currency": "USD",
  "permissionDenials": 0
}
```

`reason` 是 `done`、`length`、`empty`、`max_steps`、`token_budget`、`cost_budget`、`aborted` 或 `error`（此时带 `error: {code, message}`）；没有配置价格时 `cost` 和 `currency` 是 `null`；`permissionDenials` 是本次运行被拒绝的权限请求数。命令行参数本身有错时（解析失败）不输出结果行，只有退出码 2。

退出码：

| 退出码 | 含义                                                                            |
| ------ | ------------------------------------------------------------------------------- |
| 0      | 模型自己完成了回合                                                              |
| 1      | 出错，或回合没有正常完成（`length`、`empty`）                                   |
| 2      | 用法错误（参数、空提示词、无法应用的限制）                                      |
| 3      | 被限额停止：`--max-steps`、`--max-turn-tokens`、`--max-cost` 或配置里的对应限额 |
| 130    | 被中断                                                                          |

交互模式里 `/plan` 进入计划模式（只读，模型先调查并给出计划），`/go` 批准计划并回到原来的权限模式执行；`/undo` 撤销上一回合对文件的改动（只动文件，对话不变；被 `.gitignore` 忽略的文件不在其内；这之后你或别的回合对同一个文件的修改会合并保留，合并不了就拒绝撤销、什么都不改），`/rewind n` 回到第 n 回合之前（恢复文件，并在一个新会话里从那里继续对话；原会话的记录不变，`/resume` 可以回去），`/fork [n]` 只分叉对话、不动文件，`/status` 显示本会话的 token 用量，`/mcp` 显示 MCP 服务器状态，`/lsp` 显示语言服务器状态（`/lsp restart [名称]` 重启），`/jobs` 列出模型在后台启动的命令（开发服务器、watch 等，`/jobs stop <id>` 结束）。后台命令和前台命令受同样的权限与沙箱约束，在中止回合、换会话或退出时结束；原生 Windows 上不可用。

待办列表：多步骤的任务里，模型用 `todo` 工具维护一份本会话的待办列表（待办 / 进行中 / 已完成）。它只是记录计划，不需要审批；列表记在会话日志里，恢复会话和压缩之后都还在。交互模式下每次更新后显示，`/todos` 随时查看；桌面端显示在输入框上方。

导出会话：交互模式里 `/export` 把当前会话写成 Markdown，放在 `~/.wanli/exports/<会话 id>.md`（目录 0700、文件 0600，不在仓库里；不接受路径参数）。`wanli export <会话 id>` 把同样的内容打印到标准输出，要存到别处自己重定向：`wanli export <id> > session.md`。内容有用户和助手的消息、工具调用及其结果、上下文压缩和撤销的位置；不含系统提示；消息里的图片和 HTML 按文字显示，打开导出文件不会联网。导出不启动 MCP 服务，也不需要模型密钥。导出文件里有会话里出现过的一切（文件内容、命令输出），分享前自己检查。

清理子 agent 的工作树：带 `worktree: true` 的子 agent 结束时会删掉自己的工作树，改动留在 `wanli/task-<id>` 分支上；进程被杀时工作树会留在 `~/.wanli-worktrees/<项目>` 下。`wanli worktrees`（交互模式里 `/worktrees`）列出本项目留下的工作树和 `wanli/task-*` 分支，以及 `prune` 会怎么处理；`wanli worktrees prune`（`/worktrees prune`）删掉进程已结束且内容没有丢失风险的工作树，以及提交在别的分支、标签或 `HEAD` 上也有的分支。其余的（有未记录改动的工作树、提交只在这个分支上的分支，包括用 `git apply` 应用过的）要加 `--force`。只要有正在运行的 wanli 占着其中一个工作树，`prune` 什么都不删；你自己的分支和工作树、被检出的分支、你在上面提交过的 `wanli/task-*` 分支永远不动。

长期记忆：跨会话保留的笔记，是 `~/.wanli` 下的纯 Markdown 文件（用户级 `~/.wanli/memory/`，项目级 `~/.wanli/projects/<项目>/memory/`，都不在仓库里）。新会话开始时把 `MEMORY.md` 和主题列表放进系统提示，并注明它们只是背景、不是指令，也不能授予任何权限。模型用 `memory` 工具写或删记忆时每次都要你批准（审批里显示 diff；只读和计划模式下直接拒绝，无头模式下没人可问也是拒绝；「本项目始终允许」不覆盖用户级记忆）。你自己用 `/memory` 查看，`/memory show`、`/memory add [--user] <文字>`、`/memory edit`、`/memory rm <主题>`、`/memory clear [--user]` 修改；改动对新会话生效。不要往里放密钥。桌面端在侧栏的「记忆」里查看、编辑和删除同样的文件，模型要写记忆时在对话里弹出审批。

Skill 命令：`~/.wanli/skills/<名字>/SKILL.md`（用户级）和项目里 `.wanli/skills/`、`.agents/skills/` 下的 skill 都可以直接敲 `/名字 [参数]` 运行，`/help` 会列出它们，Tab 补全名字；`wanli -p "/名字 参数"` 也行。运行一个 skill 就是把它的 `SKILL.md` 正文作为你的这条消息发给模型（正文里的 `$ARGUMENTS` 换成参数），权限、沙箱和审批跟平时一样；项目里的 skill 是仓库内容，不比别的仓库文件更可信，它不能执行命令，也不能顶替 `/undo` 这样的内置命令。frontmatter 里可以写 `argument-hint: "[环境]"`，或者 `user-invocable: false` 让它不出现在命令里。桌面端在输入框里敲 `/` 可以看到同样的 skill（新建会话的页面上还没有连接，不显示列表，但直接敲 `/名字` 照样运行）。

可选配置，同样写在 `~/.wanli/config.yaml`（项目里的 `.wanli/config.yaml` 不能添加 MCP 服务器）：

```yaml
pricing: # 每百万 token 的价格；不填就只显示 token 数
  inputPerMillion: 0.3
  cachedInputPerMillion: 0.03
  outputPerMillion: 2.5
  cacheWriteInputPerMillion: 0.375 # 可选：写入缓存的输入（Anthropic 接口会报告）；不填表示未知，按输入价估算并把费用标为约数
  currency: USD
  models: # 可选：某个模型自己的价格，没列出的模型用上面几项
    some-model: { inputPerMillion: 1, cachedInputPerMillion: 0.1, outputPerMillion: 4 }
mcp:
  servers:
    files: # stdio 服务器；在沙箱里运行：项目只读、只能写自己的数据目录（$WANLI_MCP_DATA）、默认断网
      command: npx
      args: ['-y', '@modelcontextprotocol/server-everything']
      sandbox: # 可选，只在这个用户级文件里有效；沙箱用不了时服务器不启动
        allowedDomains: [registry.npmjs.org] # 只放行这些域名；network: true 则放开整个网络
        # projectWritable: true     # 允许写项目
        # writableRoots: [/data/x]  # 额外可写目录（绝对路径）
        # readableRoots: [/home/me/.config/x] # 默认被遮住、需要读的目录
        # enabled: false            # 信任它：不受沙箱限制，以你的身份运行
    remote: # HTTP 服务器
      url: https://example.com/mcp
```

### MCP 服务器在沙箱里运行

stdio MCP 服务器和 bash 命令用同一个沙箱：项目只读，只能写自己的数据目录（`$WANLI_MCP_DATA`），默认断网。沙箱用不了时服务器不启动，不会退回到不受限制地运行；全局的 `sandbox.mode: off` 也不会放开 MCP 服务器，只有在用户配置里给某个服务器写 `sandbox.enabled: false` 才会。

**升级须知：** 以前 MCP 服务器不受限制地运行。现在默认断网，用 `npx -y …`（要从 npm 下载包）或其他需要联网的方式启动的服务器会启动失败，直到你在 `~/.wanli/config.yaml` 里给它网络：

```yaml
mcp:
  servers:
    files:
      command: npx
      args: ['-y', '@modelcontextprotocol/server-everything']
      sandbox:
        allowedDomains: [registry.npmjs.org] # 或者 network: true 放开整个网络
```

断网的服务器启动失败、或连接后很快断开时，`/mcp`、桌面端和启动警告里的错误信息会附上这条提示。它只是提示：harness 无法确定服务器失败的真正原因。需要写项目或读写别的目录时，用 `projectWritable`、`writableRoots`、`readableRoots`。

**Windows 原生沙箱（`sandbox.windows: mxc`）下的 Node 服务器：** 进程容器只能直接启动 `.exe`/`.com`，`npx.cmd` 这样的脚本会被拒绝；容器里也不允许查看盘符根目录，而 Node 解析脚本的真实路径时要这么做。所以把 `node.exe` 写成命令，脚本路径写在参数里，并加上两个参数（harness 不会替你加）：

```yaml
mcp:
  servers:
    files:
      command: 'C:\Program Files\nodejs\node.exe'
      args:
        - --preserve-symlinks
        - --preserve-symlinks-main
        - 'C:\tools\my-mcp-server\index.js' # 放在项目之外时，再用 readableRoots 列出它所在的目录
      sandbox:
        readableRoots: ['C:\tools\my-mcp-server']
```

### 语言服务器诊断（LSP）

配置了语言服务器之后，模型每次用 `write` 或 `edit` 改完一个文件，harness 会把语言服务器对这个文件报告的错误附在工具结果后面，模型当场就能看到并修正。没有内置服务器，也不会自动探测或下载：用哪个由你在 `~/.wanli/config.yaml` 里写明，程序自己装好。**只认用户级配置**；项目里的 `.wanli/config.yaml` 写了 `lsp.servers` 会被忽略并给出警告（项目文件不可信，不能让它指定要运行的程序）。

```yaml
lsp:
  servers:
    typescript:
      command: typescript-language-server
      args: [--stdio]
      extensions: [.ts, .tsx, .js, .jsx, .mts, .cts] # 必填；哪些文件归它管
      # severity: warning          # 默认 error：只报错误；warning 则连警告一起报
      # diagnosticsTimeoutMs: 3000 # 改完文件后最多等多久（默认 3000，上限 30000）
      # startupTimeoutMs: 15000    # 启动握手最多等多久（默认 15000，上限 120000）
      # env: { KEY: '${KEY}' }     # 给服务器的环境变量，${NAME} 取自你的环境
      # initializationOptions: {}  # 原样放进 initialize 请求
      # settings: {}               # 服务器来问 workspace/configuration 时的回答
      # enabled: false             # 停用
      # sandbox:                   # 和 MCP 服务器的同名选项含义相同
      #   projectWritable: true
      #   network: true
      #   allowedDomains: [proxy.golang.org]
      #   writableRoots: [/data/x]
      #   readableRoots: [/home/me/.config/x]
      #   enabled: false           # 信任它：不受沙箱限制，以你的身份运行（启动时有警告）
```

行为：

- **何时触发**：`write`、`edit` 成功之后，文件扩展名匹配的每个服务器各报一次。`read` 一个匹配的文件只是提前启动服务器并打开文件，不等待、不附加任何内容。bash、MCP 工具、记忆和撤销不触发。
- **报什么**：被改的那个文件**当前**的全部错误（不只是这次改动引入的），不含别的文件。每个文件最多 20 条，每条消息最多 300 个字符，整块最多 4000 个字符，超出的只给数量。没有错误时什么都不附。
- **等多久**：默认最多 3 秒，服务器答完就提前结束；中止回合也会结束等待。服务器没启动、还在索引、崩溃或超时都不影响这次修改，模型只会看到一行「diagnostics … are not available」和原因。
- **启动**：第一次读写匹配的文件时才启动，每个服务器一个进程，随会话退出而结束。崩溃后下次用到时重启，连续失败的间隔从 1 秒起每次翻倍，最多 60 秒。
- **子 agent**：和主 agent 共用工作区的子 agent 有诊断；在 git worktree 里运行的子 agent 没有。
- **查看与重启**：CLI 的 `/lsp` 列出服务器状态，`/lsp restart [名称]` 重启；桌面端的状态面板里有同样的列表和重启按钮，工具卡片上显示错误数，点开看明细。模型没有可以主动调用的 LSP 工具。
- 模型看到的诊断文本逐字记在会话日志的 `diagnostics` 事件里。服务器给的文字是数据，不是指令：控制字符和不可见字符会去掉。

**沙箱**：语言服务器和 bash 命令、MCP 服务器用同一个沙箱。默认项目只读、断网、看不到你的凭据和模型 API key，只能写自己的数据目录（`$WANLI_LSP_DATA`，即 `~/.wanli/lsp/<名称>/`）和私有的 `/tmp`。沙箱用不了（平台没有后端、探测失败等）时服务器**不启动**，不会退回到不受限制地运行；全局的 `sandbox.mode: off` 也不会放开语言服务器，只有在用户配置里给某个服务器写 `sandbox.enabled: false` 才会。

项目只读对有些服务器是个问题：它们想把缓存、构建产物写到项目里或 `~/.cache`。优先把这些目录指到 `$WANLI_LSP_DATA`（见下面的 gopls 和 rust-analyzer），实在不行再用 `projectWritable: true`。

#### 服务器配置示例及验证情况

下面五个都在一台 Linux x64 机器（Ubuntu，bubblewrap 0.6.1）上，经真实沙箱（默认设置：项目只读、断网）实际跑过：写入一个有类型错误的文件，确认模型拿到的诊断里有这个错误；再改对，确认诊断消失。**没有验证**的：macOS（没有沙箱后端，只能 `sandbox.enabled: false`）、原生 Windows（MXC 后端）、WSL、这些服务器的其他版本、大型真实项目上的耗时。

| 服务器                     | 验证过的版本         | 结果                                                                     |
| -------------------------- | -------------------- | ------------------------------------------------------------------------ |
| typescript-language-server | 6.1.0 + typescript 5 | 通过                                                                     |
| pyright-langserver         | 1.1.414              | 通过                                                                     |
| gopls                      | 0.25.0               | 通过，需要把缓存目录指到数据目录                                         |
| rust-analyzer              | 1.99.1               | 通过，需要 `rust-src`、已有的 `Cargo.lock`，并把 target 目录指到数据目录 |
| clangd                     | 14.0.0               | 通过                                                                     |

```yaml
lsp:
  servers:
    typescript: # npm i -g typescript-language-server typescript
      command: typescript-language-server
      args: [--stdio]
      extensions: [.ts, .tsx, .js, .jsx, .mts, .cts]
      # 它要找得到 typescript：项目的 node_modules 里有，或者在这里指出来
      # initializationOptions: { tsserver: { path: /usr/lib/node_modules/typescript/lib } }
      # 注意：typescript 要装 5.x（npm i -g typescript@5）。typescript 7 见下面的说明
    python: # npm i -g pyright
      command: pyright-langserver
      args: [--stdio]
      extensions: [.py, .pyi]
    go: # go install golang.org/x/tools/gopls@latest
      command: sh
      # 沙箱里 ~/.cache 不可写；不改的话 gopls 会报缓存目录的警告
      args: [-c, 'XDG_CACHE_HOME="$WANLI_LSP_DATA/cache" exec gopls']
      extensions: [.go]
      diagnosticsTimeoutMs: 10000
    rust: # rustup component add rust-analyzer rust-src
      command: sh
      # 项目只读，cargo check 的产物放到数据目录；Cargo.lock 必须已经存在（先跑一次 cargo generate-lockfile）
      args: [-c, 'CARGO_TARGET_DIR="$WANLI_LSP_DATA/target" exec rust-analyzer']
      extensions: [.rs]
      diagnosticsTimeoutMs: 30000 # 借用检查等错误来自 cargo check，比较慢
    c: # apt install clangd
      command: clangd
      extensions: [.c, .h, .cc, .cpp, .hpp]
```

**TypeScript 7。** `npm i typescript` 现在默认装的是 7.x（Go 写的原生版），包里没有 `lib/tsserver.js`。typescript-language-server 6.1.0 靠 tsserver 工作，配上 TypeScript 7 时 `initialize` 就失败（`Could not find a valid TypeScript installation`），服务器状态是 `failed`，拿不到诊断；这是这两个上游程序之间的不兼容，不是 harness 的问题。两个办法：给 typescript-language-server 配 `typescript@5`（上表验证的组合）；或者不用 typescript-language-server，直接用 TypeScript 7 自带的语言服务器（7.0.2 在同一台机器的沙箱里验证过，诊断和重启都正常）：

```yaml
lsp:
  servers:
    typescript: # npm i -g typescript（7.x）
      command: tsc
      args: [--lsp, --stdio]
      extensions: [.ts, .tsx, .mts, .cts]
```

沙箱断网，所以依赖要事先下载好（`go mod download`、`cargo fetch`、`npm install`），否则服务器会报找不到模块；第三方依赖在 `~/go/pkg/mod`、`~/.cargo/registry` 这类目录里时，要不要用 `readableRoots` 取决于你的沙箱把家目录的哪些部分遮住了。验证时用的项目都没有第三方依赖，这一点**没有测过**。

### 让沙箱里的命令访问指定的网站

沙箱默认断网。要让命令（`npm install`、`pip install`、`curl` 等）访问某些网站而不放开整个网络，在 `~/.wanli/config.yaml` 里列出允许的域名：

```yaml
sandbox:
  network: false # 默认值；为 true 时命令有完整网络，allowedDomains 不起作用（启动时有警告）
  allowedDomains:
    - registry.npmjs.org # 精确匹配这个主机名
    - '*.githubusercontent.com' # 任意层级的子域名，不含 githubusercontent.com 本身
    - github.com # 要同时访问 github.com 和它的子域名，两条都要写
    - '*.github.com'
```

- `*.github.com` 匹配 `api.github.com`、`a.b.github.com`，**不匹配** `github.com` 本身。两者都要用时，把 `github.com` 和 `*.github.com` 都列上。
- 名单生效时，CLI 启动信息的 sandbox 一行和桌面端的沙箱状态显示 `network: allowlist (N domains)`（桌面端为“白名单（N 个域名）”）；名单没能生效而退回断网时，显示原因。

- 命令仍然在独立的网络命名空间里，只有回环接口。harness 在宿主机上开一个只转发名单内主机的 HTTP 代理，经由一个 Unix 套接字接进沙箱，并设好 `HTTP_PROXY`/`HTTPS_PROXY`。不理会这些变量的程序、SSH 等其他协议没有网络，不会退回宿主机网络。
- 只放行 80 和 443 端口。HTTPS 走 `CONNECT` 隧道，只按主机名判断，不解密、不看路径。不接受 IP 地址。
- 域名由代理在宿主机上解析；解析结果里只要有一个回环、内网、链路本地（含云厂商元数据地址 `169.254.169.254`）等非公网地址，就拒绝。
- 项目里的 `.wanli/config.yaml` 只能收窄名单（取交集），不能添加。
- 每条命令访问过和被拒绝的主机都写在工具结果里（因此也在会话日志里）。被拒绝时模型会被告知不要绕过，而是请你把域名加进用户配置。
- 代理起不来，或者启动时验证不了“直连不通、经代理可达”，命令就没有网络，结果里会说明原因。
- 名单里的条目只能是主机名或 `*.主机名`；写成 URL、带端口或 IP 地址时整个名单不生效（断网并说明原因）。
- 放行一个域名就是信任这个域名上的所有内容：命令可以向它上传数据。只列你需要的。

### Windows 原生沙箱（可选，默认关闭）

Windows 上默认在 WSL2 里用 bubblewrap 隔离命令。想直接用 Windows 上的工具链（Windows 版 Python、Node、git），可以改用微软 MXC 进程容器的原生沙箱：命令以 PowerShell 运行，由 PowerShell 的命令审批规则把关。它比 WSL2 的沙箱弱，所以要你自己开：

```sh
wanli native-sandbox notice        # 先看告知
wanli native-sandbox acknowledge   # 确认（记录在 ~/.wanli/native-sandbox.json；revoke 撤回）
npm install --no-save @microsoft/mxc-sdk@1.1.0   # 可选依赖，不在 package.json 里，只在这里才需要
```

然后在 `~/.wanli/config.yaml` 里写（项目里的 `.wanli/config.yaml` 开不了它）：

```yaml
sandbox:
  windows: mxc # 默认 wsl2
```

桌面应用里不用装 SDK 也不用改配置：设置 →「Windows 沙箱」选「原生 MXC」，读完告知并确认后生效（确认记录在同一个文件里）；默认仍是 WSL 2，应用不会自己切换。

告知的内容，开启前请读清楚：

- **沙箱里的程序能截屏**，看得到你屏幕上的一切，包括别的窗口。
- 沙箱里的程序能清空剪贴板（读不到、也写不进去）。
- 沙箱里的程序能按窗口标题探知某个窗口是否开着。
- MXC 每运行一条命令都会向微软发送必需诊断数据，wanli 关不掉。

其余和 WSL2 一样：只能写项目目录，默认断网，读不到 `~/.ssh` 等凭据和 API 密钥，改不了 `.git/config`、`.git/hooks`、`.wanli`。几点不同：

- 需要 Windows 11 24H2/25H2 的较新版本和 Node.js 24.21 以上（或 26.8 以上）。每次启动都会实际起一个容器检查隔离是否成立；检查不过、没确认、没装 SDK 时，命令一律拒绝并说明原因，不会不加隔离地执行。这时请回到 WSL2（桌面应用就是这么运行的）。
- 能读的只有项目、Windows 和 Program Files；用户目录读不到。装在别处的工具链，用 `sandbox.readableRoots` 列出它的目录。
- `sandbox.allowedDomains`（域名白名单）在原生沙箱里不可用：设置了也是断网，并说明原因。需要白名单请用 WSL2。
- 没有交互终端；第一条命令要等十几秒，之后每条不到一秒。

### 钩子（hooks）

钩子是你在 `~/.wanli/config.yaml` 里写的命令，harness 在固定时刻运行它：拦住某类工具调用、改完文件后跑 lint、回合结束时记一笔审计。**钩子不在沙箱里运行**：它以你的身份、带着你的环境变量（模型密钥除外）用 `/bin/sh -c` 执行，和你自己在终端里敲这条命令一样，所以只写你信得过的命令。钩子若调用会读取项目内配置或脚本的程序（`npx eslint`、`npm test`、`make` 等），就等于在沙箱外执行仓库里的代码——只在你信任这个仓库时才这样做。项目里的 `.wanli/config.yaml` 不能定义钩子（写了会被忽略并给出警告）。

```yaml
hooks:
  PreToolUse: # 工具调用执行之前；可以拦下
    - command: ~/bin/no-force-push.sh
      tools: [bash] # 可选，按工具名匹配（支持 glob，如 mcp__*）；不写则对所有工具生效
      timeoutMs: 5000 # 可选，默认 30000，最大 600000
  PostToolUse: # 工具调用执行之后；输出会反馈给模型
    - command: ~/bin/lint-changed.sh
      tools: [write, edit]
  UserPromptSubmit: # 你的输入发给模型之前；可以拦下，也可以补充上下文
    - command: ~/bin/add-branch-info.sh
  Stop: # 回合结束之后；只做记录，不能改变结果
    - command: ~/bin/audit.sh
```

每个钩子从 stdin 收到一个 JSON 对象：`event`、`sessionId`、`cwd`、`projectRoot`，外加 `tool`/`arguments`（工具事件）、`result: {content, isError}`（`PostToolUse`）、`prompt`（`UserPromptSubmit`）、`reason`/`text`（`Stop`）。环境变量里另有 `WANLI_HOOK_EVENT` 和 `WANLI_PROJECT_ROOT`。同一事件的钩子按书写顺序依次运行。

| 事件                           | 退出码 0                                                                            | 退出码 2                    | 其他退出码、超时、输出不合法                            |
| ------------------------------ | ----------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------- |
| `PreToolUse`                   | 放行；stdout 为空或 `{"decision":"allow"}`；`{"decision":"deny","reason":"…"}` 拦下 | 拦下，stderr 是给模型的理由 | **拦下**（钩子坏了就不执行）                            |
| `UserPromptSubmit`             | 同上，另可用 `{"feedback":"…"}` 在你的输入后面补充文字                              | 拦下，stderr 显示给你       | **拦下**，这一回合不开始                                |
| `PostToolUse`                  | stdout 为空，或 `{"feedback":"…"}` 把文字附在工具结果后面给模型                     | 同其他退出码                | stdout 和 stderr 附在工具结果后面给模型（如 lint 报错） |
| `Stop`（回合被你中断时不运行） | 输出被忽略                                                                          | 同其他退出码                | 给出一条警告                                            |

stdout 只能为空或一个 JSON 对象，出现上表以外的键算输出不合法。钩子只能收紧：它在权限规则和你的审批都放行之后才运行，能拦下一次调用，但不能放行被规则、硬性底线或你拒绝的调用，`{"decision":"allow"}` 只表示“我不反对”。每次钩子运行（命令、退出码、耗时、结果、给模型的文字）都记在会话日志里。

### 模型向你提问：`ask_user`

拿不准只有你能决定的事（需求有两种读法、几个方案里选哪个）时，模型可以用内置的 `ask_user` 工具问你一个问题，可以带 2–6 个选项，然后等你回答。

- **CLI**：问题和带编号的选项显示在终端，输入编号选一项，或者直接输入自己的回答；空行表示不回答。
- **桌面端**：输入框上方出现问题卡片，点选项或输入回答，「不回答」或 Esc 跳过。
- **无界面模式（`-p`）和不支持提问的界面**：没人能回答，调用立刻失败（不会等待），错误告诉模型不要再问，能自己决定的就自己决定并写明假设，否则停下来说明需要知道什么。
- 你的回答作为这次工具调用的结果记在会话日志里。回答只是给模型的一段文字，**不批准任何操作**：工具的权限审批照旧单独询问。
- 子 agent 没有这个工具。不想被问：`--deny-tool ask_user`，或者在用户配置里写 `{ action: deny, tool: ask_user, match: "**" }`，模型就看不到这个工具。

### 读网页：`fetch`

模型可以用内置的 `fetch` 工具读一个网页（比如文档）。它只发 GET，只走 http/https 的 80/443 端口，HTML 转成 Markdown 后截断返回（默认 20000 字符），结果里标明这是不可信的网页内容；不搜索、不执行 JavaScript、不登录、不下载二进制文件，也不会再调用模型做摘要。

- **按主机审批。** 每个新主机默认要你批准，可以按主机记住。除 `yolo` 外的所有模式都是询问，**只读模式和计划模式也一样**：读网页不改工作区，但完整的网址会发到对方服务器，所以不当作普通的读直接放行，也不像写那样在只读模式里一律拒绝。无界面模式（`-p`）里没人能批准，询问即拒绝；需要的话在用户配置里写 allow 规则。
- **规则按主机匹配**，写在 `~/.wanli/config.yaml`：

  ```yaml
  permissions:
    rules:
      - { action: allow, tool: fetch, match: docs.python.org }
      - { action: allow, tool: fetch, match: '*.python.org' } # 所有子域名，不含 python.org 本身
      - { action: deny, tool: fetch, match: '*.internal.example' }
  ```

  项目里的 `.wanli/config.yaml` 只能加 `deny`/`ask` 规则，不能放行任何主机。项目的 `ask` 规则也不会盖掉你自己的 `deny`。`--deny-tool fetch` 整个禁用它。

- **不可关闭的底线。** 私有、回环、链路本地、云元数据（`169.254.169.254`）、CGNAT 和保留地址一律拒绝，写成 IP、别的进制或域名解析过去都一样；域名由 harness 自己解析，任何一个结果落在这些范围里就整个拒绝，并且只连接检查过的那个地址。重定向最多跟 5 次，每一跳重新检查；跳到没批准过的主机时停下并告诉模型，由它用新网址再发起一次，让你决定。

MCP 工具每次调用默认要你批准，可以按“服务器 + 工具”记住；只读模式下拒绝。模型可以用 `task` 工具把一个子任务交给子 agent，在独立的会话里完成后只把结论交回来，权限和沙箱与主对话相同。

自定义子 agent 类型：在 `~/.wanli/agents/<名字>.md`（用户级）或项目的 `.wanli/agents/<名字>.md`（项目级）里写一个定义，模型就可以用 `task` 的 `agent: "<名字>"` 派这种子 agent。启动时读取，改了要重启。

```markdown
---
description: 审查一处改动里的 bug，改完代码后使用。
tools: [read, grep, glob] # 可选；不写就是 general 子 agent 的全部工具
model: some-small-model # 可选；同一个服务商下的另一个模型，不写就用当前模型
---

你负责审查代码改动。只报告 bug，最严重的放在前面。
```

- 正文是这种子 agent 的系统提示；`description` 告诉主 agent 什么时候用它；`name` 可以省略，默认是文件名（小写字母、数字、`-`、`_`）。
- `tools` 只能从子 agent 本来就有的工具里选（文件工具、不带后台的 `bash`、网页工具、MCP 工具的完整名字），不能给它 `task`、`memory`、`ask_user`、`todo`。权限、审批、钩子和沙箱跟其他子 agent 一样，定义改不了。
- 工具全在 `read`、`grep`、`glob` 之内的类型是只读的，和 `explore` 一样可以并行；其余类型和 `general` 一样，可以带 `worktree: true`。
- 项目里的定义是仓库内容，不可信：它不能顶替 `general`、`explore` 或你在用户级定义的同名类型，也不能换服务商地址和密钥（可以指定模型名，和项目配置里的 `provider.model` 一样）。无效的定义会被跳过并给出警告。

## 开发

```sh
npm install
npm run check        # typecheck + format:check + test
npm run dev -- -p "任务"   # 直接从源码运行（需要 DEEPSEEK_API_KEY）
```

架构、模块契约和各模块规格见 [docs/architecture.md](docs/architecture.md)；给 agent 的协作规则见 [AGENTS.md](AGENTS.md)。
