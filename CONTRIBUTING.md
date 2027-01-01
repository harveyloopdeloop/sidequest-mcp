# Contributing to sidequest-mcp

Thank you for considering a contribution. This file says what the project is and is not, how to run the development loop, how to add a provider, which suites must stay green and how a change lands. Security issues have their own path at the end.

## Scope

sidequest-mcp is an MCP server that consults other AI providers through the official subscription CLIs you already pay for (Codex CLI and the Antigravity CLI), plus a Deep Research handoff to the ChatGPT, Gemini and Claude apps and a Chrome extension for the handoff step. The server spawns a CLI from an argument array under your own login, or hands you a prompt and an app URL. It never holds an API key, never drives an app and never opens a network connection of its own.

### What we will not merge

- Multi-model orchestration workflows such as code review, consensus, debate or planning across models. The server answers one question with one provider; orchestration belongs to the client.
- Anything that drives the ChatGPT, Gemini or Claude apps' Deep Research through browser automation, private endpoints or extracted session tokens. Research is a handoff: you run it in the app yourself, under the app's own terms.
- Providers that need an API key or read a credential file: nothing under `~/.codex`, `~/.gemini` or `~/.config/antigravity`, no `auth.json`, no API-key environment variables.
- Modified or patched CLIs. The server runs the vendor's binary as installed.
- Any network call from the server, the native messaging host or the extension.
- Content scripts or host permissions in the extension.

## Development loop

- Node 22.18 or later (`engines.node` is `>=22.18`); CI runs Node 22 and 24.
- `npm ci` installs the pinned dependencies.
- `npm run typecheck` type-checks `src/`, `test/`, `scripts/` and the extension.
- `npm test` builds, then runs the offline suite. The fake `codex`, `agy` and `pbcopy` shims under `test/shims/` stand in for the real CLIs, so it needs no CLI, no login, no Chrome and no clipboard.
- `npm run smoke:live` is manual only: it spends real quota against the real CLIs and apps and never runs in CI.

### Running Claude Code and Chrome against a clone

```sh
git clone https://github.com/harveyloopdeloop/sidequest-mcp.git
cd sidequest-mcp
npm ci && npm run build
```

- MCP server: an entry with `"command": "node"` and `"args": ["/ABSOLUTE/PATH/TO/sidequest-mcp/dist/index.js"]`.
- Native messaging host: `node dist/index.js install-chrome-host`. It replaces the registration of a global install; run `sidequest-mcp install-chrome-host` to switch back.
- Extension: load the clone's `extension/` directory unpacked. It has the same id as the packaged one, so remove the packaged one from `chrome://extensions` first. After a change, run `npm run build` and press the reload button there.
- `npx sidequest-mcp` does not work inside a clone: npm resolves the name to the clone itself and finds no command.

## Adding a provider

1. Implement `ProviderModule` from `src/providers/types.ts`: `id`, `displayName`, `auth`, the optional `ask` or `research` capability, and `healthcheck`. Capabilities are derived from the members you implement; there is no separate capability list to maintain.
2. Register the module in the `providers` array in `src/providers/index.ts`. The order is fixed (it is the order `list_providers` reports), the id must be kebab-case and a duplicate id is rejected at start-up.
3. A CLI provider composes `cliAsk` with a `CliAskDefinition` (`src/providers/cli-ask.ts`) and a `CliSpec` for health (`src/providers/cli-health.ts`). Keep its argv in a pure module next to `src/providers/codex-argv.ts` and `src/providers/agy-argv.ts`, snapshot-tested in `test/argv.test.ts` against `test/helpers/forbidden-flags.ts`. The prompt is passed as exactly one argument, the CLI runs in the fresh temporary working directory with `shell: false`, and a POSIX `#!/bin/sh` shim for the CLI goes into `test/shims/`.
4. An app provider is `handoffProvider(app)` from `src/providers/handoff.ts`.
5. Health lines are constant templates. They never contain CLI output, so no account identifier can reach a tool result.
6. Update the tests and docs that pin the provider count and ids: `test/providers.contract.test.ts` ("the registry has the five providers in fixed order"), `test/config.test.ts`, `test/ask.stdio.test.ts`, `test/config.stdio.test.ts`, `examples/config.example.json` and the Providers table in `README.md`.

## Suites that must stay green

- `test/guards.test.ts`: no shell, no `exec` family, no stdout writes under `src/`, no credential paths or API-key names, no forbidden CLI flags (comments included), and only two files may start a process.
- `test/argv.test.ts`: the exact argument arrays of every CLI provider.
- `test/providers.contract.test.ts`: the registry and the `ProviderModule` contract of every provider.
- `test/extension.manifest.test.ts`: exactly five permissions, no content scripts, no host permissions, and the source needles of the extension.
- `test/install-chrome-host.test.ts`: the native messaging host installer.
- `test/package.test.ts`: the `package.json` fields, the examples entry, the version shared with the extension manifest and the changelog, the config key table and the npm pack list.

Docs rule: the 12-key config table lives in the module comment of `src/config.ts` and is copied byte-for-byte into `README.md` and `examples/README.md`. Change all three or none; `test/package.test.ts` compares them.

## How contributions land

1. Open a pull request from a fork. CI runs `npm run typecheck` and `npm test` on Node 22 and 24.
2. The maintainer lands it from the command line as commits under the maintainer identity, for example with `gh pr checkout`, `git merge --squash` and `git commit`.
3. You are credited by GitHub handle in the commit body and in `CHANGELOG.md`.
4. No co-author trailer and no generated-with line is added to a commit, and the GitHub web merge buttons are not used.

## Security issues

Do not open a public issue for a vulnerability. Follow `SECURITY.md`.
