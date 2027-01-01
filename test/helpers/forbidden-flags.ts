/**
 * CLI flags the server must never pass (S02 research 4.1): they widen the
 * sandbox, auto-approve actions, run remotely or change how the prompt is
 * read. One list, two consumers: the argv snapshot tests check the built
 * arrays (elements and substrings) and the source guard checks every line of
 * `src/`, comments included.
 */
export const FORBIDDEN_FLAGS: readonly string[] = [
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--approve-for-me',
  '--dangerously-skip-permissions',
  'danger-full-access',
  'workspace-write',
  '--full-auto',
  '--yolo',
  '--trust',
  '--add-dir',
  '--cloud',
  '--remote',
  '--oss',
  'accept-edits',
  '--input-format',
  '--prompt-interactive',
];
