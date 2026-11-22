# wanli-harness

自研的小内核 agent harness（TypeScript，Node ≥ 22.18）。设计借鉴 Pi、Codex CLI、OpenCode、Hermes、DeepSeek Harness，代码全部自己写。

- 线性 agent loop，6 个工具：`read` `write` `edit` `grep` `glob` `bash`
- JSONL 追加式会话日志，可恢复、可分叉，自动压缩
- allow/ask/deny 规则文件 + 不可绕过的硬性底线，bash 在 Linux 上走 bubblewrap 沙箱
- 分层 `AGENTS.md` + `SKILL.md`
- OpenAI 兼容接口（默认 DeepSeek）

## 开发

```sh
npm install
npm run check        # typecheck + format:check + test
npm run dev -- -p "任务"   # 直接从源码运行（需要 DEEPSEEK_API_KEY）
```

架构、模块契约和各模块规格见 [docs/architecture.md](docs/architecture.md)；给 agent 的协作规则见 [AGENTS.md](AGENTS.md)。
