# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x (the `main` branch) | yes |

There is no other release line. A fix lands on `main` and is listed in `CHANGELOG.md`.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: open the repository's Security tab and press "Report a vulnerability", or go to `https://github.com/harveyloopdeloop/sidequest-mcp/security/advisories/new` directly. The report is visible only to you and the maintainer.

Do not open a public issue or pull request for a vulnerability.

Please include:

- the affected component (server, native messaging host, Chrome extension or installer);
- the version or commit;
- steps to reproduce, or a proof of concept;
- the impact as you understand it.

What to expect:

- an acknowledgement in the advisory thread;
- a fix on `main`, with a `CHANGELOG.md` entry;
- credit by GitHub handle in the advisory, if you want it.

## Scope

In scope: the code in this repository, that is the MCP server (`src/`), the native messaging host (`src/host/`), the Chrome extension (`extension/`) and the `install-chrome-host` installer (`src/install/`).

Out of scope:

- the vendors' CLIs and apps (Codex CLI, the Antigravity CLI, and the ChatGPT, Gemini and Claude apps); report those to their vendors;
- misconfiguration of your own `.mcp.json` or config file, for example pointing `binPaths` at a binary you do not trust.

## Hardening pointers

The guarantees below are enforced by the test suite, so a regression fails `npm test`:

- No shell. Every CLI is started from an argument array with `shell: false`, and only two files under `src/` may start a process (`test/guards.test.ts`).
- Fixed argument arrays. The exact argv of every CLI provider is snapshot-tested, the prompt is always exactly one argument, and a forbidden-flag list rejects every sandbox-widening or auto-approving flag anywhere under `src/`, comments included (`test/argv.test.ts`, `test/helpers/forbidden-flags.ts`, `test/guards.test.ts`).
- Read-only codex sandbox with the shell tools removed, and agy headless print mode: `--sandbox read-only --ephemeral --disable shell_tool --disable unified_exec -c approval_policy="never"` for codex, `--disable-slash-commands` for agy, and a fixed server-side preamble on every prompt telling the model it has no shell, file system or approval channel (`test/argv.test.ts`, `test/ask-preamble.test.ts`, `test/guards.test.ts`).
- No credential files. Nothing under `~/.codex`, `~/.gemini` or `~/.config/antigravity` is read, and no API-key variable is named anywhere under `src/` (`test/guards.test.ts`).
- No network. The server, the host and the extension open no connections of their own. The extension has exactly five permissions, no host permissions and no content scripts, and its chrome API surface is pinned (`test/extension.manifest.test.ts`); the host, the installer and the job store import no child-process module and spawn nothing (`test/guards.test.ts`).
- Job store permissions: job directories are created 0700 and files 0600, and every write is atomic (`test/jobs.store.test.ts`).
- Constant health lines: CLI output never reaches a tool result (`test/cli-health.test.ts`, `test/providers.contract.test.ts`).
