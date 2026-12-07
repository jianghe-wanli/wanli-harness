# AGENTS.md

wanli-harness is a small-kernel agent harness. Read [docs/architecture.md](docs/architecture.md) before changing anything under `src/`.

## Layout

```
src/core/         kernel contracts, loop, config, projection (contract-owned)
src/app.ts        composition root: the only place modules are wired together
src/llm/          model providers: OpenAI-compatible, Anthropic, Gemini
src/tools/fs/     read, write, edit, grep, glob
src/tools/bash/   bash tool and sandbox
src/permissions/  allow/ask/deny engine and hard floors
src/session/      JSONL session store and compaction
src/context/      AGENTS.md, skills, system prompt
src/checkpoint/   workspace checkpoints and restore
src/subagent/     task tool (subagents)
src/mcp/          MCP client and tools
src/memory/       long-term memory: plain-file store and the memory tool
src/cli/          interactive and headless CLI
src/server/       `wanli serve`: the protocol service interface processes drive; `wanli acp` (src/server/acp)
src/testing/      in-memory fakes for tests (not shipped)
desktop/          the desktop app, a separate npm package (see desktop/README.md)
```

## Commands

```sh
npm install
npm run check          # typecheck + format:check + test; must pass before pushing
npm run test -- src/llm   # focused tests
npm run format         # prettier --write
npm run dev -- --help  # run from source (Node strips types; no build step)
```

## Rules

- **Module boundaries.** A module imports only from `src/core` and its own directory. Modules never import each other; `src/app.ts` wires them. Only `src/cli` and `src/server` may import `src/app.ts`. `desktop/` imports types from `src/core` only, as `import type`.
- **Contracts are frozen.** Do not edit `src/core/**`, `src/app.ts`, or another module's directory to make your module work. If a contract is wrong or insufficient, say so in the PR description and work within the current contract.
- **Factory signatures are the seam.** Keep each module's exported factory in `index.ts` compatible with its current options and return types. A factory may return a subtype.
- **ESM + erasable TypeScript only.** Relative imports end in `.ts`. No enums, namespaces, or parameter properties (`erasableSyntaxOnly`). Type-only imports use `import type`.
- **Dependencies.** Prefer Node built-ins. Runtime dependencies are `picomatch` and `yaml`; adding another needs a stated reason in the PR.
- **Errors.** Expected failures use `HarnessError` subclasses with a code. Tools return `isError: true` for expected failures instead of throwing. Never swallow an error silently.
- **Model-visible ⟺ logged.** Anything sent to the model must be reconstructable from the session log.
- **Safety fails closed.** When a sandbox or permission check cannot be applied, refuse; never fall back to unconfined execution.
- **Untrusted input.** Project files (including `.wanli/config.yaml` and `AGENTS.md`), model output and tool arguments are untrusted. Validate at those boundaries; trust TypeScript types elsewhere.
- **Tests.** Colocate `*.test.ts` next to the code. Tests use temp directories, never the real home or network. Use fakes from `src/testing`. Tests describe behaviour, not implementation.
- **Comments.** Default to none; explain why, not what. Public contract members carry a one-line JSDoc.
- **Model-facing text** (tool names, descriptions, prompts, error messages returned to the model) is English, short, and tells the model what to do next.
