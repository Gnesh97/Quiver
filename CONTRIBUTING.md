# Contributing to Quiver

## Setup

You need Node.js 22.12 or newer, `pnpm` and `git`.

```bash
pnpm install
pnpm build
pnpm --filter @acp/desktop start
```

The repository layout is described in [README.md](README.md). [AGENTS.md](AGENTS.md) holds the working rules for coding agents. It is written in Turkish; these are the limits every change has to respect:

- The desktop app is a thin client. Business logic, SQLite, git worktrees, CLI processes and `node-pty` belong in `apps/daemon`, never in Electron's main or renderer process.
- Keep `contextIsolation: true`, `sandbox: true` and `nodeIntegration: false`. IPC is only for local desktop tasks, such as starting the daemon or picking a folder.
- The API token reaches the daemon through stdin. Never write it to disk in plain text or put it in arguments or the environment.
- The daemon uses one synchronous `better-sqlite3` connection, prepared statements, and transactions for writes with several steps. Migrations are numbered SQL files that only go forward.
- Raw CLI output goes to `data/runs/<run_id>.jsonl`. SQLite only holds event summaries and offsets.
- Ending a process ends its whole tree, and a restarted daemon cleans up what a crash left behind.

## Checks

Run these in this order before you open a pull request:

```bash
pnpm build
pnpm typecheck
pnpm test
```

Build first: packages import each other's compiled output.

Tests must be deterministic and must not call a language model. If you change an adapter's command line or parser, also run `pnpm test:adapters`. It calls the installed CLIs with your own subscription and loads your own CLI settings, MCP servers and hooks; see the [adapter guide](packages/adapters/README.md), which also explains how to add a new adapter.

- In multi-account fixtures, use a distinct `claudeConfigDir` or `codexHome` directory for each account. Antigravity shares one quota pool.

## Version rule

Development moves one version at a time: v0.1.0, v0.2.0 (checkpoints and early conflict warnings), v0.3.0 (quota management), v0.4.0 (GitHub issues and draft pull requests), v0.5.0 (skills), v0.6.x, v0.7.0 (current), then later versions (more tools). Do not add files, tables or abstractions for a later version before every item and acceptance criterion of the current one is done and tested. If you are unsure where a change fits, open an issue first.

## Pull requests

- Work on a branch and keep each pull request to one topic.
- Use [Conventional Commits](https://www.conventionalcommits.org/) messages, such as `fix(daemon): release the slot on spawn failure`.
- Define shared contracts in `packages/shared` (Zod), and add any database migration, before the code that uses them.
- Do not commit secrets, `.env` files or unmasked CLI output.

## License

The project is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`); see [LICENSE](LICENSE). By contributing you agree that your contribution is licensed under the same terms.
