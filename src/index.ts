#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { INSTALL_USAGE, defaultInstallDeps, runInstallChromeHost } from './install/chrome-host.ts';
import { createServer } from './server.ts';

/**
 * Entry point of the `sidequest-mcp` bin (D032). With no arguments it serves
 * MCP over stdio, exactly as before: fd 1 is the wire and nothing else may
 * print to it. `install-chrome-host` runs the Chrome native messaging host
 * installer (src/install/chrome-host.ts does every filesystem step; this file
 * imports nothing from fs). Anything else prints the usage on stderr and
 * exits 2 before any server is created or any file is written.
 */
const args = process.argv.slice(2);

if (args.length === 0) {
  serveStdio(() => createServer(process.env), {
    onerror: (err) => console.error('[sidequest-mcp]', err),
  });
} else if (args[0] === 'install-chrome-host') {
  process.exitCode = runInstallChromeHost(args.slice(1), {
    env: process.env,
    platform: process.platform,
    execPath: process.execPath,
    ...defaultInstallDeps(),
  });
} else {
  console.error('usage: sidequest-mcp                              serve MCP over stdio (no arguments)');
  console.error(`       ${INSTALL_USAGE}`);
  process.exitCode = 2;
}
