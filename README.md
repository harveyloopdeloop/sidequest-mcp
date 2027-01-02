# sidequest-mcp

[![ci](https://github.com/harveyloopdeloop/sidequest-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/harveyloopdeloop/sidequest-mcp/actions/workflows/ci.yml)

sidequest-mcp is an MCP server that lets Claude Code consult other AI providers through the subscription CLIs and apps you already pay for, where PAL-style servers route every question through an API key. Codex CLI and Antigravity CLI answer one-shot, web-grounded questions under your own login. Deep Research is handed to the ChatGPT, Gemini or Claude app: the server gives you the exact prompt and the app URL, you run the research in the app yourself, and the finished report is imported back and paged into the conversation. No API keys, no app automation, no shell.

## Status

- Version 0.1.4, published to npm as `sidequest-mcp` and developed in this GitHub repository: install it once with `npm install -g sidequest-mcp`, as described below. No MCP Registry listing and no Chrome Web Store item; the Chrome extension comes in the npm package and is loaded unpacked.
- What ships: a stdio MCP server for Claude Code, the tested client, where the tools appear as `mcp__sidequest-mcp__<tool>`; a Chrome extension for the Deep Research handoff with its native messaging host; and the `install-chrome-host` installer that registers the host with Chrome.
- Node >= 22.18. CI runs Node 22 and 24; the dev machine runs Node 26.
- macOS tested. The clipboard copy of the research prompt uses `pbcopy`; on Linux `meta.clipboard` reports `skipped` and everything else behaves the same. Windows is not supported: the `ask` runner relies on POSIX process groups.

## Install into Claude Code

One global install brings the MCP server, the Chrome native messaging host and the Chrome extension, so all three have the same version.

1. Install the package (Node >= 22.18):

   ```sh
   npm install -g sidequest-mcp
   ```

2. Register the server in Claude Code for all your projects:

   ```sh
   claude mcp add --scope user sidequest-mcp -- sidequest-mcp
   ```

   For one project only, copy the `sidequest-mcp` object from [`examples/claude-code.mcp.json`](examples/claude-code.mcp.json) into the `mcpServers` object of the project's `.mcp.json` instead, and keep every other entry as it is. Edit that file by hand: `claude mcp add --scope project` rewrites it and has been reported to replace `${VAR}` placeholders in other entries.

   ```json
   {
     "mcpServers": {
       "sidequest-mcp": {
         "type": "stdio",
         "command": "sidequest-mcp",
         "args": []
       }
     }
   }
   ```

3. Start a new Claude Code session. With a project entry it asks once whether to use the project's MCP servers; approve `sidequest-mcp`.

4. Call `list_providers`. Every provider shows its health and the exact command that fixes it; CLI providers also show the resolved binary path.

The CLIs themselves are installed and logged in outside this server: `brew install --cask codex` then `codex login`; `brew install --cask antigravity-cli` then `agy login`. The popup for the Deep Research handoff is optional; see [Chrome extension](#chrome-extension). The config file, the env-override form and the rules behind each key are in [`examples/README.md`](examples/README.md).

If the server does not start when Claude Code is launched from the GUI rather than a terminal, `node` is probably not on its PATH. Name both files absolutely in the entry; `command -v node` and `npm root -g` print the two locations, for example on Apple Silicon with Homebrew:

```json
"command": "/opt/homebrew/bin/node",
"args": ["/opt/homebrew/lib/node_modules/sidequest-mcp/dist/index.js"]
```

To update, run `npm install -g sidequest-mcp@latest`, start a new Claude Code session and, if you use the extension, press its reload button in `chrome://extensions`.

To uninstall, run these in order, then remove the extension in `chrome://extensions`:

```sh
sidequest-mcp install-chrome-host --uninstall
claude mcp remove --scope user sidequest-mcp
npm uninstall -g sidequest-mcp
```

## Providers

| Id | Display name | Auth | Capability | What runs or opens |
| --- | --- | --- | --- | --- |
| `codex-cli` | Codex CLI (ChatGPT subscription) | `subscription-cli` | `ask` | `codex exec --web-search live --sandbox read-only --ephemeral --skip-git-repo-check --json --disable shell_tool --disable unified_exec -c approval_policy="never" -o <tmp>/last-message.md [--model M] [--effort E] -- <prompt>` |
| `gemini-cli` | Antigravity CLI (Google AI subscription) | `subscription-cli` | `ask` | `agy -p <prompt> --output-format json --print-timeout <n>s --disable-slash-commands [--model M] [--effort E]` |
| `chatgpt-app` | ChatGPT app (Deep Research by handoff) | `handoff` | `research` | `https://chatgpt.com/` |
| `gemini-app` | Gemini app (Deep Research by handoff) | `handoff` | `research` | `https://gemini.google.com/app` |
| `claude-app` | Claude app (Research by handoff) | `handoff` | `research` | `https://claude.ai/new` |

The CLI providers run the command shown in a fresh temporary working directory; the prompt is always exactly one argument. That `<prompt>` argument is the server's fixed headless preamble followed by your question: both CLIs run without a human to approve anything, so every command, file or permission request is refused automatically, and a model that does not know this ends the turn with no answer (observed with both CLIs on 2026-12-28). The preamble tells it so and asks for an answer from web search with sources; codex additionally runs with its shell tools disabled. The app providers return the plain URL and never open or drive the app. A CLI binary is found through the configured `binPaths.<bin>` first, then PATH, then `binDirs` (`/opt/homebrew/bin`, `/usr/local/bin` by default).

`list_providers` reports one health line per provider. Every line is a constant template: the output of `codex login status` and `agy login --status` is never read, so no account identifier can reach a tool result.

```text
ready
ready (handoff)
codex not found on PATH; install with `brew install --cask codex`, then run `codex login`
agy not found on PATH; install with `brew install --cask antigravity-cli`, then run `agy login`
not logged in; run `codex login`
not logged in; run `agy login`
status check timed out after 5000 ms; run `codex login status` yourself
configured codex path <path> is not an executable file (SIDEQUEST_CODEX_BIN); fix the path or unset it
disabled (enabledProviders); add <id> to enabledProviders in <path> or to SIDEQUEST_ENABLED_PROVIDERS
```

Health is cached per binary for a short window, so a burst of `list_providers` calls spawns at most one status process per CLI. A disabled provider is not health-checked at all.

## Tools

- `ask` sends a one-shot, web-grounded question to a CLI provider (`codex-cli` or `gemini-cli`) under your own login and blocks until the CLI answers (about a minute for a short question, ten minutes or more for a broad one; `askTimeoutMs` ends a run after 20 minutes by default); the server prepends its headless preamble to the prompt (see [Providers](#providers)), so ask questions that web search can answer; `model` and `effort` (`low`, `medium`, `high`) are optional, and the app providers reject it with a pointer at `research_start`.
- `research_start` starts a research job with an app provider and returns it in state `awaiting-user` with the exact prompt to paste and the app URL; CLI providers reject it with a pointer at `ask`.
- `research_status` returns the state of a job by `jobId` (`awaiting-user` or `done`) with the provider and timestamps, so you can see whether `research_result` will return a report yet.
- `research_result` returns the imported report of a `done` job, paged; for an `awaiting-user` job it returns the status, the prompt and the app URL again instead of an error.
- `research_import` stores the report you copied from the app under an existing job, from `text` or from a file `path`; a job that is already `done` is overwritten only with `replace: true`.
- `list_providers` lists every provider with its health line, the fix command when it is not ready, its capabilities, whether it is enabled, the resolved binary path of a CLI, and a `config` block naming the config file that was read (or would be read).

Every result is one JSON text block. A success carries `ok: true` and `provider`; `ask` and `research_result` add `text`, `totalChars` and `meta`, and `research_result` also `truncated`, `offset` and `nextOffset`. The research tools add `jobId` and `status`, and when present `prompt`, `appUrl`, `createdAt`, `finishedAt`, `source` and `reportChars`. The `meta` of `ask` holds `bin`, `command` (the argv with the prompt replaced by `<prompt>` and the temp directory by `<cwd>`), `durationMs`, `exitCode`, the applied `model` and `effort`, and for `gemini-cli` the envelope bookkeeping (status, turns, seconds, token usage); it never holds the prompt or the raw output.

Long text: `ask` returns the whole answer in one result. It is not stored, so calling `ask` again runs the question again; an `offset` argument is refused before anything runs. `research_result` reads a stored report and pages it: `text` is capped at `outputCap` characters per call (default 20000), and when `nextOffset` is not null, call it again with `offset = nextOffset` until it is null; a truncated `text` ends with a one-line `[truncated: ...]` notice that says the same.

Errors are tool results with `isError: true` and the body `{ "ok": false, "error", "message", "fix" }`, where `fix` is the one action you can take. The error names are `ProviderNotAvailable` (unknown or disabled provider, CLI missing or not logged in, binary could not start), `ProviderTimeout` (`askTimeoutMs` exceeded or the client cancelled; the CLI's process group was killed), `ProviderTemporaryError` (Antigravity reported a retryable error or `context deadline exceeded` from Google's service; the same call usually works after a short wait, and the server never retries by itself), `ProviderOutputError` (non-zero exit, unexpected output shape, output overflow), `CapabilityNotSupported` (`ask` on an app provider, `research_start` on a CLI provider), `JobNotFound`, `ImportRejected` and `ConfigError`. Anything unexpected is reported as `InternalError` with only its message; the stack goes to the server's stderr.

## Deep Research by handoff

1. Call `research_start` with an app provider and a `brief`. The result is a job in state `awaiting-user` with `jobId`, `prompt` (the brief wrapped in a fixed frame that asks for a Markdown report with inline source URLs and a final Sources section), `appUrl`, and `meta.clipboard`: `copied` on macOS, otherwise `disabled (SIDEQUEST_CLIPBOARD=0)`, `skipped (no pbcopy on PATH)` or `failed (<reason>)`. The record is on disk before the clipboard step, so a hung copy can never lose the job.
2. Open `appUrl`, paste the prompt and run the app's Deep Research. In the Claude app the feature is called "Research".
3. When the report is finished, copy it with the app's own copy button. Save it as a `.md` file, or keep it on the clipboard to paste.
4. Call `research_import` with the `jobId` and either `path` (the saved file) or `text` (the pasted report). The job becomes `done` with `source: claude-code`, `finishedAt`, `reportChars`, and `meta.importedFrom` plus `meta.bytes`.
5. Call `research_result` with the `jobId` and page with `offset = nextOffset` until it is null.

The two job states are `awaiting-user` and `done`. Jobs live in `~/.local/state/sidequest-mcp/jobs/<id>/` as `job.json` and `report.md`; directories are created 0700 and files 0600, every write is atomic, `XDG_STATE_HOME` is honoured (`$XDG_STATE_HOME/sidequest-mcp`), and `stateDir` or `SIDEQUEST_STATE_DIR` moves the store elsewhere. Records survive server restarts and Claude Code sessions, so a job started in one session can be imported and read in the next. Job ids have the form `j_` followed by 16 hex characters.

Import rules, each rejection an `ImportRejected` with a `fix`:

- Exactly one of `text` or `path`, not both and not neither.
- A `path` is absolute or starts with `~/`; it is resolved with realpath and must be a regular file with no hidden directory segment (no path component starting with `.`), with the extension `.md`, `.markdown` or `.txt`, and under `importMaxBytes` (2 MB by default, checked on `stat` before anything is read). The server reads it as your user.
- Pasted `text` must also be under `importMaxBytes`, and the report must not be blank.
- A `done` job needs `replace: true` to be overwritten.

`research_status` and `research_result` on an `awaiting-user` job return the prompt and the URL again instead of an error, so the handoff can be relayed again at any time.

## Chrome extension

The package includes a thin Manifest V3 extension for the handoff step: an action popup that lists the research jobs waiting for you, copies their prompts and pastes the finished reports back, so the copy, the app visit and the import no longer pass through the Claude Code conversation. It asks for exactly five permissions (`nativeMessaging`, `clipboardRead`, `clipboardWrite`, `storage`, `alarms`), has no content scripts, no host permissions and no network access: it never reads a page, opens a connection or drives the app. Every copy, paste and submit is your own click; the extension only moves text between your clipboard and the job store, through the native messaging host described below.

Install, after `npm install -g sidequest-mcp`:

1. Register the native messaging host with Chrome:

   ```sh
   sidequest-mcp install-chrome-host
   ```

   The command prints what it wrote and what it baked in: `wrapper:` (`~/.local/share/sidequest-mcp/chrome-host.sh`, or under `$XDG_DATA_HOME`), `manifest:` (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.harveyloop.sidequest_mcp.json`), `node:` and `host:` (the node binary and the `dist/host/index.js` the wrapper starts), `extension id: ohehjffajkjjoiafecjhebejcdbpjiji` and, in the `next:` line, the extension directory to load in step 2. Running it again writes the same two files byte for byte.

2. Open `chrome://extensions`, enable Developer mode, press "Load unpacked" and choose the directory from the `next:` line, on Apple Silicon with Homebrew `/opt/homebrew/lib/node_modules/sidequest-mcp/extension` (in the file dialog, Cmd+Shift+G takes a pasted path). The id Chrome shows must be `ohehjffajkjjoiafecjhebejcdbpjiji`: the manifest carries a fixed `key`, so the id is the same on every machine and the host manifest's `allowed_origins` already names it. If Chrome shows another id, run the install command again with `--extension-id <id>`.

3. Pin the toolbar icon. Within a minute the badge shows the number of jobs waiting for you: no badge when there are none, `!` when the host could not be reached (the popup then says why and, when the host is not installed, names the install command).

The popup flow, for a job started with `research_start` in Claude Code:

1. The job is a card in the popup, newest first, with the provider, the first 100 characters of the brief and the local creation time. The badge picks the job up at the next one-minute alarm; the popup's refresh button lists it at once.
2. Press copy prompt. The popup asks the host for the job's full prompt and puts it on the clipboard.
3. Press open app. The app's plain URL opens in a new tab (`https://` URLs only, nothing prefilled). Paste the prompt and run Deep Research in the app yourself.
4. When the report is finished, press the app's own copy button, return to the popup and press paste report. The popup reads the clipboard once, on that click, and shows a preview: the character and line counts, the first three lines, and a warning when the text is short or starts like the job's own prompt. Nothing has been sent yet.
5. Press import report. The host stores the report under the job and the card disappears. In Claude Code, `research_status` shows `done` with `source: extension`, and `research_result` pages the report as usual. The popup lists only `awaiting-user` jobs and never overwrites a report; to replace one, use `research_import` with `replace: true`.

The native host. The host manifest names `com.harveyloop.sidequest_mcp`; the host itself is the second bin of this package, `sidequest-mcp-host` (`dist/host/index.js`), started by Chrome through the wrapper for every request. One process serves exactly one framed request (`list`, `prompt`, `import` or `status`), reads and writes the same job store through the same config file as the MCP server, writes exactly one reply on stdout and exits. It spawns nothing, keeps no state of its own and makes no network calls, and `allowed_origins` admits the one extension id only.

Caveats:

- Chrome starts the host without Claude Code's environment. A `stateDir` passed only through `SIDEQUEST_STATE_DIR` in the `env` block of `.mcp.json` (or a `SIDEQUEST_CONFIG` path set there) does not reach the host, which then lists an empty default store. Put `stateDir` in `~/.config/sidequest-mcp/config.json`, which both the server and the host read; the popup's empty state shows the job store the host resolved, so the two can be compared.
- The wrapper bakes in the `node` on PATH whose realpath is the running node, on Homebrew the stable `/opt/homebrew/bin/node` symlink, so `brew upgrade node` does not break it. A node reached through another path is baked in as given; run the install command again after that node moves. With a version manager such as nvm, global packages belong to one Node version: after switching, install the package again, run the install command again and load the extension from the new directory.
- Google Chrome on macOS only in this version. Another Chromium browser can be pointed at with `--hosts-dir <its NativeMessagingHosts directory>`; this is untested.
- `sidequest-mcp install-chrome-host --uninstall` removes exactly the two files, the wrapper and the host manifest, and reports each as `removed:` or `absent:`. The extension itself is removed in `chrome://extensions`.

## Configuration

The server reads one optional JSON file, found in this order: `SIDEQUEST_CONFIG` (an absolute path) > `$XDG_CONFIG_HOME/sidequest-mcp/config.json` > `~/.config/sidequest-mcp/config.json`. A missing file at the default location is fine; a missing or unreadable file at an explicit `SIDEQUEST_CONFIG` is a `ConfigError`. [`examples/config.example.json`](examples/config.example.json) holds every machine-independent key at its default value.

The key table below is copied from the module comment of `src/config.ts`, which is the canonical copy; the copy in `examples/README.md` is the same table.

| File key | Type / rule | Env override | Default |
| --- | --- | --- | --- |
| `outputCap` | positive integer, characters per `research_result` page | `SIDEQUEST_OUTPUT_CAP` | `20000` |
| `binDirs` | array of absolute directories searched after PATH | `SIDEQUEST_BIN_DIRS` (colon-separated; `''` = PATH only) | `/opt/homebrew/bin`, `/usr/local/bin` |
| `binPaths.codex` | absolute path of the codex binary | `SIDEQUEST_CODEX_BIN` | unset (PATH / binDirs lookup) |
| `binPaths.agy` | absolute path of the agy binary | `SIDEQUEST_AGY_BIN` | unset (PATH / binDirs lookup) |
| `healthTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_HEALTH_TIMEOUT_MS` | `5000` |
| `askTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_ASK_TIMEOUT_MS` | `1200000` |
| `stateDir` | absolute directory of the job store | `SIDEQUEST_STATE_DIR` (then `XDG_STATE_HOME`, `HOME`) | `~/.local/state/sidequest-mcp` |
| `clipboard` | boolean | `SIDEQUEST_CLIPBOARD` (`1/true/on/yes`, `0/false/off/no`) | `true` |
| `importMaxBytes` | positive integer, bytes | `SIDEQUEST_IMPORT_MAX_BYTES` | `2097152` |
| `enabledProviders` | non-empty array of provider ids | `SIDEQUEST_ENABLED_PROVIDERS` (comma-separated) | all providers |
| `providers.<id>.defaultModel` | model name: letters, digits and `. _ : / -`, not starting with `-` | `SIDEQUEST_<ID>_MODEL` | unset (the CLI's default) |
| `providers.<id>.defaultEffort` | `low`, `medium` or `high` | `SIDEQUEST_<ID>_EFFORT` | unset (the CLI's default) |

`<ID>` is the provider id upper-snake-cased: `codex-cli` reads `SIDEQUEST_CODEX_CLI_MODEL` and `SIDEQUEST_CODEX_CLI_EFFORT`. Precedence, for every key: an environment override beats the file, and the file beats the default. For `stateDir`: `SIDEQUEST_STATE_DIR` > file `stateDir` > `XDG_STATE_HOME` > `HOME`.

Any `SIDEQUEST_*` variable can be passed in the `.mcp.json` entry's `env` block; it overrides the file for that key only:

```json
"sidequest-mcp": {
  "type": "stdio",
  "command": "sidequest-mcp",
  "args": [],
  "env": { "SIDEQUEST_OUTPUT_CAP": "40000", "SIDEQUEST_ENABLED_PROVIDERS": "codex-cli,gemini-cli" }
}
```

The file is read at the first tool call and cached for the process: edits apply at the next server start, in Claude Code the next session. A bad value, in the file or in the environment, fails every tool call with a `ConfigError` naming the file and the key (and the offending value), while the six tools are still listed; `list_providers` shows which file was read in its `config` block.

## Terms of Service compliance

What follows describes what the software does, checked against the vendors' terms as they read on 2026-12-25. It is a description of behaviour, not legal advice.

- The CLI providers run the unmodified official CLIs, `codex` and `agy`, exactly as the vendor installs them, under your own login, with the prompt as one argument. Nothing is patched, proxied or reverse-engineered. The Antigravity terms and FAQ permit headless use of the CLI from another harness and forbid using its credentials in third-party software or as a raw proxy; this server does neither.
- No credential files are read (nothing under `~/.codex`, `~/.gemini` or `~/.config/antigravity`) and no token is forwarded anywhere. `test/guards.test.ts` rejects those names anywhere under `src/`.
- The consumer apps are never automated, scraped or reached through private endpoints. The OpenAI consumer Terms of Use (effective 2026-01-01) forbid automatically or programmatically extracting Output, the Anthropic Consumer Terms (2025-10-08) forbid automated access and scraping, and the Google Terms of Service (2026-07-30) forbid bypassing protective measures. Deep Research is therefore a human handoff: you paste the prompt, run the research and copy your own output back, which is what the Output-ownership clauses of those terms grant you.
- The Chrome extension has no content scripts, no host permissions and no network access. It never prefills a prompt through a URL and only moves text between your clipboard and the local job store; `test/extension.manifest.test.ts` pins the manifest and scans the extension source.
- Your own subscription terms, quotas and rate limits remain yours: every call spends your turn under your login. The project will not merge providers or features that change any of this; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Security model

- Every CLI is started from an argument array with `shell: false`; the prompt is always exactly one argument and can never be read as a flag.
- codex runs in its read-only sandbox with an ephemeral session, its shell tools removed (`--disable shell_tool --disable unified_exec`) and `approval_policy="never"`; agy runs in headless print mode, which refuses every permission request on its own, with slash commands disabled. Every prompt carries the server's fixed headless preamble, so the model answers from web search instead of attempting a tool call. Argv snapshot tests pin the exact arrays, and a forbidden-flag guard fails the build if a sandbox-widening or auto-approving flag appears anywhere under `src/`, comments included.
- Each `ask` runs in a fresh private temporary directory (mode 0700) that is removed when the call ends, however it ends.
- The CLI is started as its own process group; on timeout or client abort the whole group is killed, so no helper process is left behind.
- Reports are paged through one output cap, a CLI that prints more than 4 MiB is stopped, and the health lines are constant templates: provider output is treated as untrusted text and never interpolated into messages unredacted.
- No credential files are read: nothing under `~/.codex`, `~/.gemini` or `~/.config/antigravity`, no API-key variables. A source guard test rejects those names anywhere under `src/`, and only two files may start a process at all.
- No app automation and no scraping: research is a handoff to the app you open yourself, under the apps' terms.
- What is written where: research jobs under `~/.local/state/sidequest-mcp/jobs/<id>/` as `job.json` and `report.md` (directories 0700, files 0600, atomic writes; `stateDir` or `XDG_STATE_HOME` moves the store); each `ask` uses a private temporary directory prefixed `sidequest-ask-` that is removed when the call ends; `install-chrome-host` writes exactly `~/.local/share/sidequest-mcp/chrome-host.sh` and `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.harveyloop.sidequest_mcp.json`; the config file is only read. Nothing else is written.
- What leaves the machine: only the prompt text, to the CLI you chose, under your own login. The server itself makes no network calls.
- The executable proofs: `test/guards.test.ts` (no credential paths, no forbidden flags, only two spawning files), `test/argv.test.ts` (the exact argument arrays), `test/extension.manifest.test.ts` (the five permissions, no content scripts, no host permissions), `test/install-chrome-host.test.ts` (exactly the two files, byte-identical on a re-run) and `test/package.test.ts` (the package metadata and the npm pack list).

## Testing and live checks

These commands run in a clone of this repository; [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, including how to run Claude Code and Chrome against a clone.

- `npm test` builds the server and runs the suite offline. Fake `codex`, `agy` and `pbcopy` shims under `test/shims/` stand in for the real CLIs, so it passes on a clean machine with nothing installed and never touches your clipboard or your quota. 537 offline cases.
- `npm run typecheck` type-checks `src/`, `test/` and `scripts/`.
- GitHub Actions runs `npm ci`, typecheck and test on Node 22 and 24, with no secrets, no real CLIs and no live smoke run.
- Manual live checks against the real CLIs and apps, on the dev machine only and never in CI:

  ```sh
  npm run smoke:live -- preflight
  npm run smoke:live -- ask [codex-cli|gemini-cli|all] [prompt...]
  npm run smoke:live -- research start <chatgpt-app|gemini-app|claude-app> [brief...]
  npm run smoke:live -- research status <jobId>
  npm run smoke:live -- research import <jobId> --path <file> | --text-from-stdin [--replace]
  npm run smoke:live -- research result <jobId> [--offset N]
  npm run smoke:live -- e2e
  ```

  Quota: `e2e` spends one codex and one agy turn, and `ask` spends one turn per provider. Clipboard: `e2e` copies the handoff prompt to the macOS clipboard; `SIDEQUEST_CLIPBOARD=0` keeps it untouched. The paging leg of `e2e` assumes the default `outputCap`. The `--` after `smoke:live` is required: without it npm drops `--path`, `--offset`, `--replace` and `--text-from-stdin` before they reach the script. A bare `npm run smoke:live` exits 2 so quota is never spent by accident.

## Observed on the dev machine

Measured 2026-12-25 on macOS with Node 26, codex 0.180.0, agy 1.6.4, Claude Code 2.1.332.

| Check | Where | Timing | Size / notes |
| --- | --- | --- | --- |
| `ask codex-cli` | `smoke:live e2e` | 16.2 s | 190 chars; cites a URL |
| `ask gemini-cli` | `smoke:live e2e` | 53.8 s | 438 chars; 25 412 tokens; `agy server status` inactive before and after |
| handoff import and paging | `smoke:live e2e` | import 5 ms; three pages 3 ms each | three 20 000-char pages; `nextOffset` 20000 / 40000 / null |
| Claude Code lists the six tools | `claude -p` | 11.5 s wall | five `list_providers` rows |
| `ask codex-cli` | from Claude Code (claude -p) | 22.5 s wall; `meta.durationMs` 12953 | 289 chars; cites a URL; 3 turns; USD 0.303 |
| `ask gemini-cli` | from Claude Code (claude -p) | 73.2 s wall; `meta.durationMs` 61223 | 812 chars; cites a URL; 3 turns; USD 0.263 |
| Deep Research handoff | Real Deep Research round trip | Deep Research 2 min (app); import 34 ms; 2 pages, 14 ms each | chatgpt-app; 28 113 chars; `nextOffset` 20000 / null; `source: claude-code`; no quota or rate-limit message, Deep Research offered only on a subset of models (ran on 6.2 Sol Instant) |

## Licence

MIT, Harvey Loop. See [LICENSE](LICENSE).

Distribution: the npm package `sidequest-mcp` and this GitHub repository; there is no MCP Registry listing or Chrome Web Store item. Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Vulnerability reports: [SECURITY.md](SECURITY.md). Release history: [CHANGELOG.md](CHANGELOG.md).
