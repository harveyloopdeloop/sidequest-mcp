/**
 * The extension's side of the native messaging bridge (D030, D031). Every
 * request is one `chrome.runtime.sendNativeMessage` call: Chrome starts the
 * host through the wrapper `install-chrome-host` wrote, hands it one frame
 * and returns its one reply. The request and reply shapes below are
 * hand-written mirrors of src/host/messages.ts (the extension build cannot
 * import the server's zod schemas); test/extension.manifest.test.ts pins the
 * host name against src/install/chrome-host.ts. Nothing in this file touches
 * the network, a tab or a page. The second half is the small contract the
 * popup and the service worker share: the stored snapshot and the refresh
 * message.
 */

/** Must equal `HOST_NAME` in src/install/chrome-host.ts (pinned by the manifest suite). */
export const HOST_NAME = 'com.harveyloop.sidequest_mcp';

/**
 * The four host requests. The host's `import` also accepts an optional
 * replace flag; the popup never sends it (D030: re-importing a done job
 * stays with research_import in Claude Code), so the mirror leaves it out.
 */
export type HostRequest =
  | { type: 'list' }
  | { type: 'prompt'; id: string }
  | { type: 'import'; id: string; text: string }
  | { type: 'status' };

/** The server's error vocabulary, as src/errors.ts spells it. */
export type ErrorCode =
  | 'ProviderNotAvailable'
  | 'ProviderTimeout'
  | 'ProviderTemporaryError'
  | 'ProviderOutputError'
  | 'CapabilityNotSupported'
  | 'JobNotFound'
  | 'ImportRejected'
  | 'ConfigError'
  | 'NotImplemented'
  | 'InvalidMessage'
  | 'InternalError';

/** One compact `list` row: never the prompt, never the report. */
export interface HostJobRow {
  id: string;
  provider: string;
  appUrl: string;
  createdAt: string;
  briefPreview: string;
}

export interface ListReply {
  ok: true;
  jobs: HostJobRow[];
  truncated: boolean;
  stateDir: string;
}

export interface PromptReply {
  ok: true;
  id: string;
  provider: string;
  prompt: string;
  appUrl: string;
  createdAt: string;
}

export interface ImportReply {
  ok: true;
  id: string;
  provider: string;
  status: 'done';
  finishedAt: string;
  reportChars: number;
  source: 'extension';
  bytes: number;
}

export interface StatusReply {
  ok: true;
  name: string;
  version: string;
  stateDir: string | null;
  configFile: string | null;
}

/** The host answered, but with a rejection; `message` and `fix` are shown verbatim. */
export interface HostErrorReply {
  ok: false;
  error: ErrorCode;
  message: string;
  fix: string;
}

export type HostOkReply = ListReply | PromptReply | ImportReply | StatusReply;
export type HostReply = HostOkReply | HostErrorReply;

/** The success reply a request type produces. */
export type ReplyFor<R extends HostRequest> = R extends { type: 'list' }
  ? ListReply
  : R extends { type: 'prompt' }
    ? PromptReply
    : R extends { type: 'import' }
      ? ImportReply
      : StatusReply;

/**
 * Why `sendNativeMessage` produced no reply at all: the host manifest is not
 * installed (`host-missing`), it is installed for another extension id
 * (`host-forbidden`), or Chrome could not start or talk to the host
 * (`transport`: a missing build, a crash, a malformed frame).
 */
export type HostFailureKind = 'host-missing' | 'host-forbidden' | 'transport';

/** `chrome.runtime.sendNativeMessage` failed; `message` is Chrome's `lastError` text. */
export class HostUnreachable extends Error {
  readonly kind: HostFailureKind;

  constructor(kind: HostFailureKind, message: string) {
    super(message);
    this.name = 'HostUnreachable';
    this.kind = kind;
  }
}

/**
 * Map Chrome's `lastError` text onto the three kinds. Chrome's own strings are
 * "Specified native messaging host not found." and "Access to the specified
 * native messaging host is forbidden."; everything else (host exited, failed
 * to start, communication error) is a transport failure.
 */
export function classifyLastError(message: string): HostFailureKind {
  const lower = message.toLowerCase();
  if (lower.includes('not found')) return 'host-missing';
  if (lower.includes('forbidden')) return 'host-forbidden';
  return 'transport';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A reply is an object with a boolean `ok`; a rejection also carries the three strings. */
export function isHostReply(value: unknown): value is HostReply {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false;
  if (value.ok) return true;
  return typeof value.error === 'string' && typeof value.message === 'string' && typeof value.fix === 'string';
}

/**
 * Send one request to the host and resolve with its reply (success or
 * rejection). Rejects with `HostUnreachable` when Chrome reports a
 * `lastError` or the reply is not a host reply.
 */
export function callHost<R extends HostRequest>(request: R): Promise<ReplyFor<R> | HostErrorReply> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(HOST_NAME, request, (response: unknown) => {
      const lastError = chrome.runtime.lastError;
      if (lastError !== undefined) {
        const message = lastError.message ?? 'unknown native messaging error';
        reject(new HostUnreachable(classifyLastError(message), message));
        return;
      }
      if (!isHostReply(response)) {
        reject(new HostUnreachable('transport', 'the native messaging host replied with an unexpected shape'));
        return;
      }
      resolve(response as ReplyFor<R> | HostErrorReply);
    });
  });
}

// ---------------------------------------------------------------------------
// Shared popup / worker contract: the stored snapshot and the refresh message
// ---------------------------------------------------------------------------

/** The one `chrome.storage.local` key the worker writes and the popup reads. */
export const SNAPSHOT_KEY = 'snapshot';

/** The popup asks the worker to list again (and update the badge) with this message. */
export interface RefreshMessage {
  type: 'refresh';
}

export function isRefreshMessage(value: unknown): value is RefreshMessage {
  return isRecord(value) && value.type === 'refresh';
}

/** Why the last list produced no rows: Chrome could not reach the host, or the host rejected the request. */
export interface SnapshotError {
  kind: HostFailureKind | 'host-error';
  message: string;
  /** The host's `error` code for a `host-error`. */
  code?: ErrorCode;
  /** The host's `fix` line for a `host-error`. */
  fix?: string;
}

/**
 * The last known state of the job list. After a failed list the rows and the
 * state dir of the previous successful list are kept (so the popup can still
 * render them, marked stale) and `error` says what went wrong.
 */
export interface Snapshot {
  jobs: HostJobRow[];
  truncated: boolean;
  stateDir: string | null;
  /** ISO time of the last successful list, or null when none succeeded yet. */
  listedAt: string | null;
  /** ISO time of the last attempt. */
  checkedAt: string;
  error: SnapshotError | null;
}

export function isSnapshot(value: unknown): value is Snapshot {
  return (
    isRecord(value) &&
    Array.isArray(value.jobs) &&
    typeof value.truncated === 'boolean' &&
    (value.stateDir === null || typeof value.stateDir === 'string') &&
    typeof value.checkedAt === 'string' &&
    (value.error === null || isRecord(value.error))
  );
}

/** The stored snapshot, or null when none was written yet or the stored value is not one. */
export async function readSnapshot(): Promise<Snapshot | null> {
  const stored = await chrome.storage.local.get(SNAPSHOT_KEY);
  const value: unknown = stored[SNAPSHOT_KEY];
  return isSnapshot(value) ? value : null;
}

export async function writeSnapshot(snapshot: Snapshot): Promise<void> {
  await chrome.storage.local.set({ [SNAPSHOT_KEY]: snapshot });
}

/**
 * Run one `list` and fold the outcome into a snapshot: a success replaces the
 * rows, a rejection or an unreachable host keeps `previous`'s rows and state
 * dir and records the error. Never throws.
 */
export async function fetchSnapshot(previous: Snapshot | null): Promise<Snapshot> {
  const checkedAt = new Date().toISOString();
  const carried = {
    jobs: previous?.jobs ?? [],
    truncated: previous?.truncated ?? false,
    stateDir: previous?.stateDir ?? null,
    listedAt: previous?.listedAt ?? null,
  };
  try {
    const reply = await callHost({ type: 'list' });
    if (reply.ok) {
      return { jobs: reply.jobs, truncated: reply.truncated, stateDir: reply.stateDir, listedAt: checkedAt, checkedAt, error: null };
    }
    return { ...carried, checkedAt, error: { kind: 'host-error', code: reply.error, message: reply.message, fix: reply.fix } };
  } catch (err) {
    const error: SnapshotError =
      err instanceof HostUnreachable
        ? { kind: err.kind, message: err.message }
        : { kind: 'transport', message: err instanceof Error ? err.message : String(err) };
    return { ...carried, checkedAt, error };
  }
}
