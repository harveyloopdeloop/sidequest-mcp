# Examples

- `config.example.json`: every machine-independent config key with its default value. Copy it to `~/.config/sidequest-mcp/config.json` (or `$XDG_CONFIG_HOME/sidequest-mcp/config.json`) and edit what you need. Without a file the server uses the same defaults.
- `claude-code.mcp.json`: the `.mcp.json` entry that registers the server in Claude Code through `npx -y sidequest-mcp`; nothing to replace.

## Install into Claude Code

1. Open (or create) the `.mcp.json` file in the root of the project where you want the tools, and copy the `sidequest-mcp` object from `claude-code.mcp.json` into its `mcpServers` object. Node >= 22.18 provides `npx`; the first start downloads the package from npm and caches it, so there is nothing to build or replace.
2. Keep every other entry as it is. `claude mcp add` is not recommended: it rewrites the whole file and has been reported to replace `${VAR}` placeholders in other entries.
3. To run from a clone instead (development, Chrome extension): `npm ci && npm run build` in the repository root, then use `"command": "node"` with `/ABSOLUTE/PATH/TO/sidequest-mcp/dist/index.js` replaced by the absolute path of the built `dist/index.js`.
4. Start Claude Code in that project. It asks once whether to use the project's MCP servers; approve `sidequest-mcp`.
5. Call `list_providers`. Every provider shows its health and the exact command that fixes it; CLI providers also show the resolved binary path.

If Claude Code is launched from the GUI rather than a terminal, `npx` (or `node`, on the clone route) may not be on its PATH. Use the absolute command instead, for example on Apple Silicon with Homebrew:

```json
"command": "/opt/homebrew/bin/npx"
```

On the clone route the same applies to `node`: `"command": "/opt/homebrew/bin/node"`.

## Config file

The server reads one optional JSON file, found in this order: `SIDEQUEST_CONFIG` (an absolute path) > `$XDG_CONFIG_HOME/sidequest-mcp/config.json` > `$HOME/.config/sidequest-mcp/config.json`. A missing file at the default location is fine; a missing or unreadable file at an explicit `SIDEQUEST_CONFIG` is an error. Unknown keys, wrong types and relative paths are rejected with an error that names the key and the file.

Precedence, for every key: an environment override beats the file, and the file beats the default. For `stateDir`: `SIDEQUEST_STATE_DIR` > file `stateDir` > `XDG_STATE_HOME` > `HOME`.

| File key | Type / rule | Env override | Default |
| --- | --- | --- | --- |
| `outputCap` | positive integer, characters per tool result | `SIDEQUEST_OUTPUT_CAP` | `20000` |
| `binDirs` | array of absolute directories searched after PATH | `SIDEQUEST_BIN_DIRS` (colon-separated; `''` = PATH only) | `/opt/homebrew/bin`, `/usr/local/bin` |
| `binPaths.codex` | absolute path of the codex binary | `SIDEQUEST_CODEX_BIN` | unset (PATH / binDirs lookup) |
| `binPaths.agy` | absolute path of the agy binary | `SIDEQUEST_AGY_BIN` | unset (PATH / binDirs lookup) |
| `healthTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_HEALTH_TIMEOUT_MS` | `5000` |
| `askTimeoutMs` | positive integer, milliseconds | `SIDEQUEST_ASK_TIMEOUT_MS` | `600000` |
| `stateDir` | absolute directory of the job store | `SIDEQUEST_STATE_DIR` (then `XDG_STATE_HOME`, `HOME`) | `~/.local/state/sidequest-mcp` |
| `clipboard` | boolean | `SIDEQUEST_CLIPBOARD` (`1/true/on/yes`, `0/false/off/no`) | `true` |
| `importMaxBytes` | positive integer, bytes | `SIDEQUEST_IMPORT_MAX_BYTES` | `2097152` |
| `enabledProviders` | non-empty array of provider ids | `SIDEQUEST_ENABLED_PROVIDERS` (comma-separated) | all providers |
| `providers.<id>.defaultModel` | model name: letters, digits and `. _ : / -`, not starting with `-` | `SIDEQUEST_<ID>_MODEL` | unset (the CLI's default) |
| `providers.<id>.defaultEffort` | `low`, `medium` or `high` | `SIDEQUEST_<ID>_EFFORT` | unset (the CLI's default) |

`<ID>` is the provider id upper-snake-cased: `codex-cli` reads `SIDEQUEST_CODEX_CLI_MODEL` and `SIDEQUEST_CODEX_CLI_EFFORT`.

Rules worth knowing:

- `stateDir` is not in the example because it is machine-specific. Leave it out to use `~/.local/state/sidequest-mcp`; set it (absolute) to keep research jobs elsewhere.
- `binPaths` is empty in the example. Set `binPaths.codex` or `binPaths.agy` (absolute file paths) only when a CLI is installed outside PATH and `binDirs`; `list_providers` shows the resolved path either way.
- `defaultModel` is not in the example because model names depend on your account and plan. Add `"defaultModel": "<name>"` under `providers.<id>` once you know the name your CLI accepts; an `ask` call that passes `model` still wins.
- The file is read at the first tool call and cached for the process. Edits apply at the next server start, which in Claude Code means the next session.

## Environment overrides through `.mcp.json`

Any `SIDEQUEST_*` variable can be passed in the entry's `env` block; it overrides the file for that key only:

```json
"sidequest-mcp": {
  "type": "stdio",
  "command": "npx",
  "args": ["-y", "sidequest-mcp"],
  "env": { "SIDEQUEST_OUTPUT_CAP": "40000", "SIDEQUEST_ENABLED_PROVIDERS": "codex-cli,gemini-cli" }
}
```

Do not add `SIDEQUEST_CONFIG` to the entry unless the file exists: an explicit path to a missing file makes every tool call fail with a config error.

## Chrome extension

The popup in `extension/` needs the native messaging host registered once per machine. From the npm package: `npm install -g sidequest-mcp` then `sidequest-mcp install-chrome-host`. From a clone, after `npm run build`: `node dist/index.js install-chrome-host`. Running it through `npx` is refused (npm evicts that cache; the command prints the fix).

```sh
npm install -g sidequest-mcp
sidequest-mcp install-chrome-host
```

The command writes `~/.local/share/sidequest-mcp/chrome-host.sh` (or under `$XDG_DATA_HOME`) and `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.harveyloop.sidequest_mcp.json`, prints both paths with the node path and the extension id, and writes the same bytes when run again. Flags:

- `--extension-id <id>`: allow this id instead of the default, which is the id derived from `extension/manifest.json` in a clone and the same built-in id `ohehjffajkjjoiafecjhebejcdbpjiji` from the npm package. Only needed when `chrome://extensions` shows a different id for the loaded extension.
- `--hosts-dir <dir>`: an absolute `NativeMessagingHosts` directory of another Chromium browser or profile, instead of Google Chrome's on macOS; the platform check is skipped. Untested.
- `--uninstall`: remove exactly the two files above and nothing else.

Then open `chrome://extensions`, enable Developer mode, press "Load unpacked" and choose the `extension/` directory of a clone (the extension is not in the npm package); the id shown must match the one the command printed. The host reads the config file but not the `env` block of `.mcp.json`, so a job store moved with `SIDEQUEST_STATE_DIR` must also be named as `stateDir` in `config.json`.
