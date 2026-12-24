# gnsh-orchestrator

Desktop and daemon control plane for orchestrating local subscription-based AI coding CLIs (`codex-cli`, `claude-code`, `antigravity-cli`) in one workspace.

## Structure

- `apps/daemon` — Local background service managing sessions, SQLite migrations, and CLI process execution (`node-pty`, `better-sqlite3`).
- `apps/desktop` — Electron desktop client built with React 19, Vite, Tailwind CSS v4, `@xterm/xterm`, and CodeMirror 6.
- `packages/shared` — Shared Zod schemas and cross-package contracts.
- `packages/core` — Core orchestration logic and deterministic state transitions.
- `packages/adapters` — CLI adapters, output parsers, and error classifiers.
- `config` — Runtime and workspace configuration files.

## Commands

Requires Node.js >= 22 and `pnpm`.

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test:adapters` checks the installed CLIs with your own subscription. See [CONTRIBUTING.md](CONTRIBUTING.md).

Run the desktop app after building:

```bash
pnpm --filter @acp/desktop start
```

## Upgrading and uninstalling

The daemon keeps running after you close the window, so tasks can finish. On Windows, choose **File > Stop Daemon & Quit** before you upgrade or uninstall. The installer waits while the daemon is running, and uninstalling ends a running daemon together with its tasks.

## Notes

- Development follows the phased roadmap referenced in `AGENTS.md`.
- Orchestration targets existing local CLI subscriptions rather than raw third-party HTTP API keys.
- Agent workers run as the same OS user as the daemon, so they are not isolated from it beyond each CLI's own sandbox and deny rules.

## License

GNU Affero General Public License v3.0 (AGPL-3.0) — see [LICENSE](LICENSE).
