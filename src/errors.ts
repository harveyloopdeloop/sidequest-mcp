import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * Result shape every tool handler returns. This is the SDK's own
 * `CallToolResult` (exported from the package root in 2.6.0), so handlers
 * wrapped by `withToolErrors` plug straight into `server.registerTool`.
 */
export type ToolResult = CallToolResult;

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

/**
 * Base class of every error the server reports to a client. `code` is the
 * stable machine-readable name, `fix` is the one-line action the user can
 * take. Fields are assigned in the constructor body because the build uses
 * `erasableSyntaxOnly` (no parameter properties).
 */
export class SidequestError extends Error {
  readonly code: ErrorCode;
  readonly fix: string;

  constructor(message: string, code: ErrorCode, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
    this.name = new.target.name;
  }
}

export class ProviderNotAvailable extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ProviderNotAvailable', fix);
  }
}

export class ProviderTimeout extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ProviderTimeout', fix);
  }
}

/** The provider's own service failed in a way that usually clears by itself: the same call is worth repeating. */
export class ProviderTemporaryError extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ProviderTemporaryError', fix);
  }
}

export class ProviderOutputError extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ProviderOutputError', fix);
  }
}

export class CapabilityNotSupported extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'CapabilityNotSupported', fix);
  }
}

export class JobNotFound extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'JobNotFound', fix);
  }
}

export class ImportRejected extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ImportRejected', fix);
  }
}

export class ConfigError extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'ConfigError', fix);
  }
}

export class NotImplemented extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'NotImplemented', fix);
  }
}

/** A native messaging frame the host cannot serve: malformed, oversized, truncated, or not one of the four request types (D031). */
export class InvalidMessage extends SidequestError {
  constructor(message: string, fix: string) {
    super(message, 'InvalidMessage', fix);
  }
}

/** JSON body of every `isError: true` tool result. */
export interface ToolErrorPayload {
  ok: false;
  error: ErrorCode;
  message: string;
  fix: string;
}

/**
 * The single choke point that turns a thrown value into an `isError` tool
 * result. A `SidequestError` is reported with its own code, message and fix.
 * Anything else becomes `InternalError`: only its message reaches the client,
 * while the full error (with stack) goes to stderr, which is the server log
 * under stdio and never part of the tool text.
 */
export function toToolError(err: unknown): ToolResult {
  let payload: ToolErrorPayload;
  if (err instanceof SidequestError) {
    payload = { ok: false, error: err.code, message: err.message, fix: err.fix };
  } else {
    console.error('[sidequest-mcp] internal error', err);
    payload = {
      ok: false,
      error: 'InternalError',
      message: err instanceof Error ? err.message : String(err),
      fix: 'unexpected server error; check the server stderr log and report it',
    };
  }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}
