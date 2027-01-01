import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError } from '../errors.ts';

/**
 * Chrome extension id derivation (D030, D032). An extension whose manifest
 * carries a fixed `key` gets the same id on every machine, and Chrome
 * derives that id from the key alone: SHA-256 over the DER SubjectPublicKeyInfo
 * bytes, the first 32 hex digits, each digit shifted from `0-9a-f` onto
 * `a-p`. `install-chrome-host` uses the derived id as the default
 * `allowed_origins` entry of the host manifest, so the committed
 * `extension/manifest.json` and the installed host manifest always agree
 * without the user copying anything from chrome://extensions. Pure apart
 * from the one manifest read: no stdout, no process state.
 */

/** A Chrome extension id: exactly 32 letters `a` to `p` (hex digits shifted by ten). */
export const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

/**
 * The id Chrome derives from the fixed `key` committed in extension/manifest.json.
 * `install-chrome-host` uses it when that manifest is not on disk: a package
 * install (`npm install -g sidequest-mcp`) ships `dist/` only, so there is no
 * manifest to read, while a clone keeps deriving the id from the file. The
 * install suite pins this constant equal to
 * `extensionIdFromKey(readExtensionKey(MANIFEST))`, so it cannot drift from the key.
 */
export const FIXED_EXTENSION_ID = 'ohehjffajkjjoiafecjhebejcdbpjiji';

const KEY_FIX =
  'restore the fixed "key" of extension/manifest.json, or pass --extension-id <id> with the id chrome://extensions shows';

/** The id Chrome derives from a manifest `key` (base64 of a DER SubjectPublicKeyInfo). */
export function extensionIdFromKey(keyBase64: string): string {
  const der = Buffer.from(keyBase64, 'base64');
  // A DER SubjectPublicKeyInfo is a SEQUENCE (tag 0x30); an empty or non-DER
  // value is a broken manifest, not a legitimately different id.
  if (der.length === 0 || der[0] !== 0x30) {
    throw new ConfigError('extension key is not the base64 of a DER SubjectPublicKeyInfo', KEY_FIX);
  }
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  return hex.replace(/[0-9a-f]/g, (digit) => String.fromCharCode(0x61 + parseInt(digit, 16)));
}

/** The `key` string of the extension manifest at `manifestPath`; a missing file, invalid JSON or a missing key is a `ConfigError` naming the path. */
export function readExtensionKey(manifestPath: string): string {
  let text: string;
  try {
    text = readFileSync(manifestPath, 'utf8');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    const reason = typeof code === 'string' ? ` (${code})` : '';
    throw new ConfigError(`cannot read the extension manifest ${manifestPath}${reason}`, KEY_FIX);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(`extension manifest ${manifestPath} is not valid JSON`, KEY_FIX);
  }
  const key = parsed !== null && typeof parsed === 'object' ? (parsed as { key?: unknown }).key : undefined;
  if (typeof key !== 'string' || key.length === 0) {
    throw new ConfigError(`extension manifest ${manifestPath} has no "key" string`, KEY_FIX);
  }
  return key;
}

/** The repo's `extension/manifest.json`, resolved from `src/install/` and from `dist/install/` alike. */
export function defaultManifestPath(): string {
  return fileURLToPath(new URL('../../extension/manifest.json', import.meta.url));
}
