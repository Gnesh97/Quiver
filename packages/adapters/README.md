# Writing an adapter

An adapter teaches the daemon to drive one coding CLI that runs on the user's own subscription. It builds the command line, turns the CLI's output lines into events and classifies failures. It does not start processes: the daemon does that, without a shell.

The built-in adapters are the reference: [`codex-cli.ts`](src/codex-cli.ts), [`claude-code.ts`](src/claude-code.ts) and [`antigravity-cli.ts`](src/antigravity-cli.ts).

## The contract

`AdapterContract` is defined in [`packages/shared/src/adapter.ts`](../shared/src/adapter.ts).

| Member | What it must do |
|---|---|
| `id` | Stable identifier such as `codex-cli`. Configuration files refer to the adapter by it. |
| `binary` | Command name looked up on `PATH`. Windows `.exe` and `.cmd` shims are resolved by `resolveExecutable` in `@acp/core`. |
| `capabilities` | The flags listed below. |
| `buildCommand(input)` | Returns `{ command, args, cwd }` for a new non-interactive run. |
| `buildResumeCommand(input)` | The same for continuing the session `input.sessionId`. |
| `parseLine(line, stream)` | Turns one `stdout` or `stderr` line into an event. It must not throw; unknown lines become plain events. |
| `healthCheck(binaryOverride?)` | Reports whether the CLI is installed, with its version. `probeCliVersion` does this with `--version`. |
| `classifyError(text, rules)` | Returns `rate_limit`, `auth`, `transient` or `unknown`. Reuse `classifyError` from `error-classifier.ts`; the patterns come from `errorRules` in `providers.yaml`. |

### Run input

`cwd` and `prompt` are always set. `model`, `effort`, `settingsFile`, `addDirs`, `mcpConfigFile` and `mcpBridge` are optional; use the ones the CLI supports.

- `readOnly` must map to a mode in which the CLI cannot change files.
- Put the prompt where the CLI cannot read it as an option, for example after `--`. If the CLI takes it as the value of a flag, pass it as the next argument.
- Never put secrets in `args`. Other local processes can read them; the daemon passes them in the environment.
- Clamp `effort` to what the CLI accepts with `clampEffort`.

### Parsed events

`ParsedAdapterEvent` has `type`, `summary`, `data`, `highSignal` and an optional `externalSessionId`.

- `type` is usually `run.output`, `run.tool` or `run.error`.
- Only `highSignal` events are stored in the database. The raw stream is kept in the run's log file.
- Set `externalSessionId` as soon as the CLI reports it. The daemon keeps the first one and uses it to resume.
- The summaries of `run.error` events, and `stderr` lines, are what `classifyError` receives after a failed run.

### Capabilities

| Flag | Meaning |
|---|---|
| `supportsJsonStream` | The CLI writes one JSON object per line. |
| `supportsMidFlightSteering` | A running turn accepts new instructions. When `false`, steering stops the run first. |
| `supportsSessionResume` | `buildResumeCommand` continues an earlier session and `parseLine` reports the session ID. |
| `supportsMcpInjection` | The CLI can be given the daemon's MCP server for a single run. |
| `supportsEffortFlag` | The CLI accepts a reasoning effort level. |
| `supportsApprovalHook` | The CLI can ask an external hook before it runs a tool. |

The daemon currently acts on `supportsMidFlightSteering`, `supportsSessionResume` and `supportsMcpInjection`. The other three describe the CLI and are shown in the task preview data, so declare them truthfully.

## Registering the adapter

1. Add the class in `packages/adapters/src/` and register it in the `adapters` map in [`src/index.ts`](src/index.ts), with an `export *` line next to the others.
2. Add a membership to [`config/providers.yaml`](../../config/providers.yaml):

   ```yaml
     - id: example-primary      # letters, digits, "-" and "_"
       adapter: example-cli     # the adapter's id
       label: Example Primary
       binary: example
       priority: 4              # lower numbers are tried first
       concurrencyLimit: 2
       windowLimit: 50          # runs allowed per window
       windowDurationSec: 18000
       enabled: true
   ```

3. Add the adapter under `tierModels` in [`config/routing.yaml`](../../config/routing.yaml). Use `null` to keep the CLI's default model:

   ```yaml
     example-cli:
       fast: null
       balanced: null
       frontier: null
   ```

   The daemon copies these files into the user's configuration directory only when they are missing there, so an existing installation has to add the two entries by hand.

4. Add the install and login hints to `CLI_HELP` in [`apps/desktop/src/renderer/lib/setup.ts`](../../apps/desktop/src/renderer/lib/setup.ts).
5. If the CLI takes permission deny rules from a settings file, add their format to [`src/deny-settings.ts`](src/deny-settings.ts). Without them the CLI is not kept away from the daemon's private files.
6. If `supportsMcpInjection` is `true` and the CLI needs a configuration file rather than arguments, add that step where the daemon already does it for `claude-code` and `antigravity-cli`: `apps/daemon/src/orchestrator/run-orchestrator.ts` and `apps/daemon/src/chat/lead-chat-orchestrator.ts`.
7. Add the id to the list in [`src/adapters.live.ts`](src/adapters.live.ts).

## Golden fixtures

Parser tests replay recorded output, so they need neither the CLI nor a subscription. The fixtures are in [`fixtures/`](fixtures) and the tests in [`src/golden-trace.test.ts`](src/golden-trace.test.ts).

1. **Record.** In a new, empty git repository, run the CLI with the arguments that `buildCommand` produces and save `stdout`:

   ```bash
   mkdir /tmp/fixture && cd /tmp/fixture && git init
   codex exec --json --color never --sandbox read-only -- "Reply with OK" < /dev/null > example-success.jsonl
   ```

   These are POSIX shell commands. On Windows run them in Git Bash; PowerShell has no `<` redirection and Windows PowerShell saves `>` as UTF-16, which the tests cannot read.

   The second line shows Codex; use your CLI's own arguments. Record a failure as well, such as a rate limit, when you can get one.

2. **Mask.** Read every line before you commit it. Replace session IDs with made-up ones, directories with `/workspace`, and remove tokens, account names, email addresses, host names, the contents of private files and lists of your own tools, plugins or MCP servers. Delete lines the test does not need.
3. **Save** it as `packages/adapters/fixtures/<cli>-success.jsonl`, one JSON object per line.
4. **Test.** Add a case to `golden-trace.test.ts` that replays the file and checks the session ID, the tool and answer events and, for a failure, the error class:

   ```bash
   pnpm build
   pnpm exec vitest run packages/adapters
   ```

## Live smoke test

```bash
pnpm build
pnpm test:adapters
```

This sends one short read-only prompt through each installed CLI in a temporary git repository, using your own login and a little of your subscription quota. A CLI that is not installed is skipped by name; one that is logged out or out of quota fails with its output. It is not part of `pnpm test`.

The CLIs run as they do for you in a terminal: they load your own settings, MCP servers, plugins and hooks. Hooks and MCP servers therefore start during the test and can have side effects, and the read-only prompt does not limit them. A failure can also come from your configuration rather than from the adapter.
