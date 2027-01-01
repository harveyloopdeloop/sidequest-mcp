/**
 * The fixed text the server puts in front of every `ask` prompt before it
 * reaches a CLI (D047). Pure: no I/O and no environment reads.
 *
 * Both CLIs run headless here: there is nobody to answer a permission
 * request, so every tool call that needs one is refused automatically. Left
 * to itself the model does not know that. Observed live on 2026-12-28 with
 * the server's exact argv: `agy -p` tried its command tool on a plain web
 * question, was denied, and returned exit 0 with an empty response; `codex
 * exec` looped on auto-rejected shell commands until the runner's timeout.
 * The same questions with this preamble were answered from web search by
 * both CLIs. The preamble is enforced here, not left to callers, because a
 * caller that forgets it spends the user's quota on an empty turn (R012).
 *
 * One line on purpose: the test shims log each invocation as a single
 * `$*` line, and a newline inside the prompt would split that record.
 */
export const ASK_PREAMBLE =
  'Context for this request: another AI agent is consulting you through a non-interactive, ' +
  'headless CLI session. There is no shell, no file system, no sandboxed command execution and ' +
  'no human who can approve anything; every command, file or permission request is refused ' +
  'automatically and ends the turn with no answer. Answer from web search and your own ' +
  'knowledge only, cite the source URLs you used, and if the question cannot be answered that ' +
  'way, say so instead of attempting a tool call.';

/** Label between the preamble and the caller's text, so the model sees where the question starts. */
export const ASK_QUESTION_LABEL = 'Question:';

/** The prompt element actually passed to the CLI: preamble, label, then the caller's text unchanged. */
export function withPreamble(prompt: string): string {
  return `${ASK_PREAMBLE} ${ASK_QUESTION_LABEL} ${prompt}`;
}
