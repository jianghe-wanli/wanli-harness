# wanli-harness

自研的小内核 agent harness（TypeScript，Node ≥ 22.18）。设计借鉴 Pi、Codex CLI、OpenCode、Hermes、DeepSeek Harness，代码全部自己写。

- 线性 agent loop，6 个工具：`read` `write` `edit` `grep` `glob` `bash`
- JSONL 追加式会话日志，可恢复、可分叉，自动压缩
- allow/ask/deny 规则文件 + 不可绕过的硬性底线，bash 在 Linux 上走 bubblewrap 沙箱
- 分层 `AGENTS.md` + `SKILL.md`
- OpenAI 兼容接口（默认 DeepSeek）

## 使用

需要 Linux、Node ≥ 22.18，以及 `bubblewrap` 和 `ripgrep`（`sudo apt-get install -y bubblewrap ripgrep`）。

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

```sh
export MY_API_KEY=...
cd 你的项目
wanli                # 交互模式
wanli -p "任务"       # 单次运行，结果写到 stdout
wanli -c             # 接着这个目录最近的会话继续
```

默认模式下写文件和执行命令需要你批准（`-p` 下无人可问，这类请求会被拒绝，用 `--mode` 调整），bash 在沙箱里运行且不能联网；`wanli --help` 列出权限模式和其他选项。

交互模式里 `/undo` 把文件恢复到上一回合之前（只恢复文件，对话不变；被 `.gitignore` 忽略的文件不在其内），`/rewind n` 回到第 n 回合之前（恢复文件，并在一个新会话里从那里继续对话；原会话的记录不变，`/resume` 可以回去），`/fork [n]` 只分叉对话、不动文件，`/status` 显示本会话的 token 用量，`/mcp` 显示 MCP 服务器状态。

可选配置，同样写在 `~/.wanli/config.yaml`（项目里的 `.wanli/config.yaml` 不能添加 MCP 服务器）：

```yaml
pricing: # 每百万 token 的价格；不填就只显示 token 数
  inputPerMillion: 0.3
  cachedInputPerMillion: 0.03
  outputPerMillion: 2.5
  currency: USD
mcp:
  servers:
    files: # stdio 服务器；在宿主机上运行，不在沙箱里
      command: npx
      args: ['-y', '@modelcontextprotocol/server-everything']
    remote: # HTTP 服务器
      url: https://example.com/mcp
```

MCP 工具每次调用默认要你批准，可以按“服务器 + 工具”记住；只读模式下拒绝。模型可以用 `task` 工具把一个子任务交给子 agent，在独立的会话里完成后只把结论交回来，权限和沙箱与主对话相同。

## 开发

```sh
npm install
npm run check        # typecheck + format:check + test
npm run dev -- -p "任务"   # 直接从源码运行（需要 DEEPSEEK_API_KEY）
```

架构、模块契约和各模块规格见 [docs/architecture.md](docs/architecture.md)；给 agent 的协作规则见 [AGENTS.md](AGENTS.md)。
