# Examples

- `config.example.json`: every machine-independent config key with its default value. Copy it to `~/.config/sidequest-mcp/config.json` (or `$XDG_CONFIG_HOME/sidequest-mcp/config.json`) and edit what you need. Without a file the server uses the same defaults.
- `claude-code.mcp.json`: the `.mcp.json` entry that starts the globally installed server in one project; nothing to replace.

## Install into Claude Code

1. `npm install -g sidequest-mcp` (Node >= 22.18).
2. For all your projects: `claude mcp add --scope user sidequest-mcp -- sidequest-mcp`. For one project only: copy the `sidequest-mcp` object from `claude-code.mcp.json` into the `mcpServers` object of the `.mcp.json` file in the project's root, by hand, and keep every other entry as it is.
3. Start a new Claude Code session; with a project entry, approve `sidequest-mcp` when it asks. Then call `list_providers`: every provider shows its health and the exact command that fixes it.

If the server does not start when Claude Code is launched from the GUI rather than a terminal, `node` is probably not on its PATH. Name both files absolutely (`command -v node` and `npm root -g` print the locations), for example on Apple Silicon with Homebrew:

```json
"command": "/opt/homebrew/bin/node",
"args": ["/opt/homebrew/lib/node_modules/sidequest-mcp/dist/index.js"]
```

## Config file

The server reads one optional JSON file, found in this order: `SIDEQUEST_CONFIG` (an absolute path) > `$XDG_CONFIG_HOME/sidequest-mcp/config.json` > `$HOME/.config/sidequest-mcp/config.json`. A missing file at the default location is fine; a missing or unreadable file at an explicit `SIDEQUEST_CONFIG` is an error. Unknown keys, wrong types and relative paths are rejected with an error that names the key and the file.

Precedence, for every key: an environment override beats the file, and the file beats the default. For `stateDir`: `SIDEQUEST_STATE_DIR` > file `stateDir` > `XDG_STATE_HOME` > `HOME`.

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
  "command": "sidequest-mcp",
  "args": [],
  "env": { "SIDEQUEST_OUTPUT_CAP": "40000", "SIDEQUEST_ENABLED_PROVIDERS": "codex-cli,gemini-cli" }
}
```

Do not add `SIDEQUEST_CONFIG` to the entry unless the file exists: an explicit path to a missing file makes every tool call fail with a config error.

## Chrome extension

The popup needs the native messaging host registered once per machine, from the global install:

```sh
sidequest-mcp install-chrome-host
```

The command writes `~/.local/share/sidequest-mcp/chrome-host.sh` (or under `$XDG_DATA_HOME`) and `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.harveyloop.sidequest_mcp.json`, prints both paths with the node path, the extension id and the extension directory to load, and writes the same bytes when run again. Flags:

- `--extension-id <id>`: allow this id instead of the default, `ohehjffajkjjoiafecjhebejcdbpjiji`, which is derived from the extension's manifest. Only needed when `chrome://extensions` shows a different id for the loaded extension.
- `--hosts-dir <dir>`: an absolute `NativeMessagingHosts` directory of another Chromium browser or profile, instead of Google Chrome's on macOS; the platform check is skipped. Untested.
- `--uninstall`: remove exactly the two files above and nothing else.

Then open `chrome://extensions`, enable Developer mode, press "Load unpacked" and choose the directory the command printed in its `next:` line; the id shown must match the one the command printed. The host reads the config file but not the `env` block of `.mcp.json`, so a job store moved with `SIDEQUEST_STATE_DIR` must also be named as `stateDir` in `config.json`.
