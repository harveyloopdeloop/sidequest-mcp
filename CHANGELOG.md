# Changelog

All notable changes to sidequest-mcp are recorded here. The format follows Keep a Changelog, and the project uses semantic versioning.

## [Unreleased]

Nothing yet.

## [0.1.4] - 2027-01-02

### Added

- `ProviderTemporaryError`: when Antigravity fails with `context deadline exceeded` or an error it marks as retryable, `ask` now says that the failure is temporary, what caused it and how long it ran, and tells the agent to wait and make the same call again. Before, this was a `ProviderOutputError` with advice to check the login or upgrade the CLI. The server still never retries by itself.

### Changed

- Other `gemini-cli` failures quote Antigravity's own error, status and reason. A turn that Antigravity stops at the `askTimeoutMs` limit is a `ProviderTimeout` instead of a `ProviderOutputError`.

## [0.1.3] - 2027-01-01

### Changed

- `askTimeoutMs` is 20 minutes by default instead of 10, so a broad question is less likely to lose its answer to the limit.
- `outputCap` applies to `research_result` only.

### Fixed

- `ask` returns the whole answer in one result. Before, an answer above `outputCap` was cut, and reading the next page ran the whole question again and paged through a different answer. The `ask` result no longer has `truncated`, `offset` and `nextOffset`, and an `offset` argument is refused before anything runs.

## [0.1.2] - 2027-01-01

### Added

- The npm package includes the built Chrome extension, so the popup no longer needs a clone or a build.

### Changed

- `install-chrome-host` ends with the exact extension directory to load in Chrome, and the popup's connection errors name the `sidequest-mcp install-chrome-host` command instead of commands for a clone.
- README and the examples describe one install, `npm install -g sidequest-mcp`, for the server, the native messaging host and the extension. An existing `npx -y sidequest-mcp` entry keeps working. Running from a clone is described in CONTRIBUTING.

### Fixed

- The advice for a Claude Code launched from the GUI: naming only the command absolutely still failed when `node` was not on the PATH, so the entry now names `node` and the server file.

## [0.1.1] - 2027-01-01

### Changed

- The `author` field of `package.json` is the name only. Questions and bug reports go through GitHub issues, vulnerability reports through GitHub private vulnerability reporting (see SECURITY.md).
- The package contract checks (the `package.json` fields, the version shared with the extension manifest and this changelog, the config key table and the npm pack list) are in `test/package.test.ts`; documentation wording is no longer pinned by tests.

## 0.1.0 - 2026-12-31 [YANKED]

Withdrawn from npm and replaced by 0.1.1, which has the same behaviour. The entry stays as the record of what that version contained.

### Added

- A stdio MCP server with six tools: `ask`, `research_start`, `research_status`, `research_result`, `research_import` and `list_providers`.
- Five providers in fixed order: `codex-cli` (Codex CLI), `gemini-cli` (the Antigravity CLI, `agy`), `chatgpt-app`, `gemini-app` and `claude-app`.
- Headless hardening for `ask`: every prompt carries a fixed server-side preamble telling the model it has no shell, file system or approval channel and must answer from web search; codex runs with `--disable shell_tool --disable unified_exec` and `approval_policy` set to `never` inside its read-only sandbox, and agy runs in print mode with slash commands disabled (its `--mode plan` flag was inert there and is gone).
- Deep Research by handoff: `research_start` returns the prompt and the app URL, `research_import` stores the finished report under the job, and `research_result` pages it; jobs live in an on-disk job store (0700 directories, 0600 files, atomic writes).
- An optional config file and `SIDEQUEST_*` environment overrides for every key, with a constant health line per provider in `list_providers`.
- A Chrome extension for the handoff step (Manifest V3, fixed extension id, exactly five permissions, no content scripts), the native messaging host `sidequest-mcp-host`, and the `install-chrome-host` subcommand that registers it.
- An offline test suite with fake `codex`, `agy` and `pbcopy` shims, and a GitHub Actions matrix on Node 22 and 24.
- README, CONTRIBUTING, SECURITY and this changelog.
- Published to npm as `sidequest-mcp`: a `.mcp.json` entry with `npx -y sidequest-mcp` starts the server. The native messaging host is installed with `npm install -g sidequest-mcp` and `sidequest-mcp install-chrome-host`, or from a clone; the installer refuses to bake a path under the npx cache. The repository is public on GitHub; there is no MCP Registry listing or Chrome Web Store item, and the extension is loaded unpacked from a clone.

[0.1.4]: https://github.com/harveyloopdeloop/sidequest-mcp/releases/tag/v0.1.4
[0.1.3]: https://github.com/harveyloopdeloop/sidequest-mcp/releases/tag/v0.1.3
[0.1.2]: https://github.com/harveyloopdeloop/sidequest-mcp/releases/tag/v0.1.2
[0.1.1]: https://github.com/harveyloopdeloop/sidequest-mcp/releases/tag/v0.1.1
