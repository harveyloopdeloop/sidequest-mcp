import {
  HostUnreachable,
  callHost,
  fetchSnapshot,
  isSnapshot,
  readSnapshot,
  writeSnapshot,
  type HostErrorReply,
  type HostJobRow,
  type RefreshMessage,
  type Snapshot,
  type SnapshotError,
} from './host-client.ts';

/**
 * The action popup (D030): the stored snapshot is rendered first (so the
 * popup opens with content even before the host answered), then the worker
 * is asked to refresh and the live list replaces it. Each awaiting-user job
 * is one card, newest first, with the provider, the brief preview and the
 * local creation time and three buttons: copy prompt, open app, paste
 * report (preview and confirm). Every piece of text, including everything
 * the host sent, is placed with `textContent`; no markup is ever built from
 * strings. Nothing here reads a page, opens a connection or prefills a URL.
 */

/** A pasted text shorter than this is probably not a report; the preview warns but still allows it. */
const SHORT_REPORT_CHARS = 200;
/** How many lines of the pasted text the preview shows. */
const PREVIEW_LINES = 3;
/** Longest preview line before it is clipped. */
const PREVIEW_LINE_CHARS = 160;
/** The install command, as README documents it, run in the sidequest-mcp checkout. */
const INSTALL_COMMAND = 'node dist/index.js install-chrome-host';
const REFRESH_MESSAGE: RefreshMessage = { type: 'refresh' };

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`popup.html has no element with id "${id}"`);
  return element as T;
}

const noticeEl = byId<HTMLElement>('notice');
const jobsEl = byId<HTMLElement>('jobs');
const footerEl = byId<HTMLElement>('footer');
const refreshButton = byId<HTMLButtonElement>('refresh');

/** First lines of prompts already fetched in this popup session, by job id (for the paste warning). */
const promptFirstLines = new Map<string, string>();

// ---------------------------------------------------------------------------
// DOM helpers: every node is created, every string lands in textContent.
// ---------------------------------------------------------------------------

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== undefined) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label: string, className?: string): HTMLButtonElement {
  const element = make('button', className, label);
  element.type = 'button';
  return element;
}

function localTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function firstNonEmptyLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
}

function clip(line: string): string {
  return line.length > PREVIEW_LINE_CHARS ? `${line.slice(0, PREVIEW_LINE_CHARS)}…` : line;
}

// ---------------------------------------------------------------------------
// Notices: install hints, host rejections, success lines
// ---------------------------------------------------------------------------

function clearNotice(): void {
  noticeEl.replaceChildren();
  noticeEl.className = 'notice';
  noticeEl.hidden = true;
}

function showNotice(kind: 'info' | 'error' | 'success', lines: readonly string[], command?: string): void {
  noticeEl.replaceChildren();
  noticeEl.className = kind === 'info' ? 'notice' : `notice ${kind}`;
  for (const line of lines) noticeEl.append(make('p', undefined, line));
  if (command !== undefined) noticeEl.append(make('code', undefined, command));
  noticeEl.hidden = false;
}

/** The notice for a failed list: the exact install command for a missing or forbidden host, the host's own words otherwise. */
function showListError(error: SnapshotError): void {
  switch (error.kind) {
    case 'host-missing':
      showNotice(
        'error',
        ['The native messaging host is not installed for this extension. In the sidequest-mcp checkout run:'],
        INSTALL_COMMAND,
      );
      break;
    case 'host-forbidden':
      showNotice(
        'error',
        [`The installed host manifest does not allow this extension (id ${chrome.runtime.id}). In the sidequest-mcp checkout run:`],
        `${INSTALL_COMMAND} --extension-id ${chrome.runtime.id}`,
      );
      break;
    case 'transport':
      showNotice('error', [
        `Could not talk to the native messaging host: ${error.message}`,
        'Run npm run build in the sidequest-mcp checkout, then open this popup again.',
      ]);
      break;
    case 'host-error':
      showNotice('error', [`${error.code ?? 'error'}: ${error.message}`, `fix: ${error.fix ?? 'see the server log'}`]);
      break;
  }
}

/** A `HostUnreachable` thrown by a card action becomes the same notice a failed list shows. */
function showUnreachable(err: HostUnreachable): void {
  showListError({ kind: err.kind, message: err.message });
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

interface Card {
  root: HTMLElement;
  status: HTMLElement;
  actions: HTMLButtonElement[];
  preview: HTMLElement;
}

function setStatus(card: Card, text: string, isError = false): void {
  card.status.textContent = text;
  card.status.className = isError ? 'card-status error' : 'card-status';
}

/** The host rejected the request: its `message` and `fix` are shown word for word; the job stays listed. */
function showRejection(card: Card, reply: HostErrorReply): void {
  setStatus(card, `${reply.error}: ${reply.message}\nfix: ${reply.fix}`, true);
}

function setBusy(card: Card, busy: boolean): void {
  for (const action of card.actions) action.disabled = busy;
}

function hidePreview(card: Card): void {
  card.preview.replaceChildren();
  card.preview.hidden = true;
}

/** The job's prompt first line, from the session cache or one `prompt` call; undefined when the host could not say. */
async function promptFirstLineOf(id: string): Promise<string | undefined> {
  const cached = promptFirstLines.get(id);
  if (cached !== undefined) return cached;
  try {
    const reply = await callHost({ type: 'prompt', id });
    if (!reply.ok) return undefined;
    const line = firstNonEmptyLine(reply.prompt) ?? '';
    promptFirstLines.set(id, line);
    return line;
  } catch {
    return undefined;
  }
}

async function copyPrompt(job: HostJobRow, card: Card): Promise<void> {
  setBusy(card, true);
  try {
    const reply = await callHost({ type: 'prompt', id: job.id });
    if (!reply.ok) {
      showRejection(card, reply);
      return;
    }
    promptFirstLines.set(job.id, firstNonEmptyLine(reply.prompt) ?? '');
    try {
      await navigator.clipboard.writeText(reply.prompt);
    } catch (err) {
      setStatus(card, `Could not write to the clipboard: ${err instanceof Error ? err.message : String(err)}`, true);
      return;
    }
    setStatus(card, `Copied ${reply.prompt.length} characters. Paste them into the app and run Deep Research.`);
  } catch (err) {
    if (err instanceof HostUnreachable) {
      showUnreachable(err);
      setStatus(card, 'The host did not answer; see the note above.', true);
    } else {
      setStatus(card, `Copy failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  } finally {
    setBusy(card, false);
  }
}

/** Open the job's plain app URL in a new tab; only https URLs are opened, nothing is prefilled. */
async function openApp(job: HostJobRow, card: Card): Promise<void> {
  if (!job.appUrl.startsWith('https://')) {
    setStatus(card, `Not opening ${job.appUrl}: only an https URL is opened.`, true);
    return;
  }
  try {
    await chrome.tabs.create({ url: job.appUrl });
    setStatus(card, 'Opened the app. Paste the prompt there, run Deep Research, then press its copy button.');
  } catch (err) {
    setStatus(card, `Could not open a tab: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

/** Read the clipboard on the click and show the preview; an empty or refused read is a one-line hint and nothing is sent. */
async function pasteReport(job: HostJobRow, card: Card): Promise<void> {
  hidePreview(card);
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch (err) {
    setStatus(card, `Could not read the clipboard (${err instanceof Error ? err.message : String(err)}). Press the app's copy button, then try again.`, true);
    return;
  }
  if (text.trim().length === 0) {
    setStatus(card, "The clipboard is empty. Press the app's copy button on the finished report, then try again.", true);
    return;
  }
  setBusy(card, true);
  try {
    const promptLine = await promptFirstLineOf(job.id);
    showPreview(job, card, text, promptLine);
    setStatus(card, '');
  } finally {
    setBusy(card, false);
  }
}

function showPreview(job: HostJobRow, card: Card, text: string, promptFirstLine: string | undefined): void {
  const lines = text.split(/\r?\n/);
  const warnings: string[] = [];
  if (text.length < SHORT_REPORT_CHARS) {
    warnings.push(`Only ${text.length} characters: a Deep Research report is usually much longer. Did you copy the report?`);
  }
  const firstLine = firstNonEmptyLine(text);
  if (promptFirstLine !== undefined && promptFirstLine.length > 0 && firstLine === promptFirstLine) {
    warnings.push('The text starts like the job\'s own prompt. Did you copy the prompt instead of the report?');
  }

  const panel = card.preview;
  panel.replaceChildren();
  panel.append(make('h2', undefined, `Import this text as the report of the ${job.provider} job?`));
  panel.append(make('p', 'count', `${text.length} characters, ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`));
  const sample = make('pre');
  sample.textContent = lines.slice(0, PREVIEW_LINES).map(clip).join('\n');
  panel.append(sample);
  if (warnings.length > 0) {
    const list = make('ul', 'warnings');
    for (const warning of warnings) list.append(make('li', undefined, warning));
    panel.append(list);
  }
  const confirm = button('import report', 'primary');
  const cancel = button('cancel');
  const row = make('div', 'actions');
  row.append(confirm, cancel);
  panel.append(row);
  panel.hidden = false;

  cancel.addEventListener('click', () => {
    hidePreview(card);
    setStatus(card, 'Nothing was imported.');
  });
  confirm.addEventListener('click', () => {
    confirm.disabled = true;
    cancel.disabled = true;
    importReport(job, card, text).finally(() => {
      confirm.disabled = false;
      cancel.disabled = false;
    });
  });
}

/** Send `import` with the id and the text only; on success the card goes away and the worker re-lists. */
async function importReport(job: HostJobRow, card: Card, text: string): Promise<void> {
  setBusy(card, true);
  try {
    const reply = await callHost({ type: 'import', id: job.id, text });
    if (!reply.ok) {
      hidePreview(card);
      showRejection(card, reply);
      return;
    }
    card.root.remove();
    showNotice('success', [
      `Imported ${reply.reportChars} characters (${reply.bytes} bytes) into job ${reply.id} (${reply.provider}).`,
      'In Claude Code, research_result reads the report and research_status shows source: extension.',
    ]);
    await requestRefresh({ keepNotice: true });
  } catch (err) {
    hidePreview(card);
    if (err instanceof HostUnreachable) {
      showUnreachable(err);
      setStatus(card, 'The host did not answer; nothing was imported. See the note above.', true);
    } else {
      setStatus(card, `Import failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  } finally {
    setBusy(card, false);
  }
}

function renderCard(job: HostJobRow, stale: boolean): HTMLElement {
  const root = make('article', stale ? 'card stale' : 'card');
  root.dataset.id = job.id;

  const header = make('header');
  header.append(make('span', 'provider', job.provider));
  const time = make('time', undefined, localTime(job.createdAt));
  time.dateTime = job.createdAt;
  time.title = job.createdAt;
  header.append(time);
  root.append(header);

  root.append(make('p', 'brief', job.briefPreview));

  const copy = button('copy prompt');
  const open = button('open app');
  const paste = button('paste report');
  const actions = make('div', 'actions');
  actions.append(copy, open, paste);
  root.append(actions);

  const status = make('p', 'card-status');
  root.append(status);
  const preview = make('section', 'preview');
  preview.hidden = true;
  root.append(preview);

  const card: Card = { root, status, actions: [copy, open, paste], preview };
  copy.addEventListener('click', () => void copyPrompt(job, card));
  open.addEventListener('click', () => void openApp(job, card));
  paste.addEventListener('click', () => void pasteReport(job, card));
  return root;
}

function renderEmpty(stateDir: string | null): HTMLElement {
  const box = make('section', 'empty');
  box.append(make('p', undefined, 'No handoff job is waiting.'));
  box.append(make('p', undefined, 'Start one with research_start in Claude Code; it shows up here within a minute.'));
  if (stateDir !== null) box.append(make('p', 'state-dir', `Job store: ${stateDir}`));
  return box;
}

// ---------------------------------------------------------------------------
// Rendering a snapshot and refreshing
// ---------------------------------------------------------------------------

function render(snapshot: Snapshot, origin: 'stored' | 'live', keepNotice = false): void {
  if (!keepNotice) clearNotice();
  if (snapshot.error !== null) showListError(snapshot.error);

  const jobs = [...snapshot.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const stale = origin === 'stored' || snapshot.error !== null;
  jobsEl.replaceChildren();
  if (jobs.length === 0) {
    if (snapshot.error === null) jobsEl.append(renderEmpty(snapshot.stateDir));
  } else {
    for (const job of jobs) jobsEl.append(renderCard(job, stale));
  }

  const parts: string[] = [];
  parts.push(`${jobs.length} waiting${snapshot.truncated ? ' (more than shown)' : ''}`);
  parts.push(`checked ${localTime(snapshot.checkedAt)}`);
  if (stale && snapshot.listedAt !== null) parts.push(`last list ${localTime(snapshot.listedAt)}`);
  if (origin === 'stored') parts.push('stored copy, refreshing…');
  footerEl.textContent = parts.join(' · ');
}

/**
 * Ask the worker to list again (so the badge follows); if the worker does
 * not answer with a snapshot, list from here and store the result so the
 * next popup open still has it.
 */
async function refreshThroughWorker(): Promise<Snapshot> {
  try {
    const response: unknown = await chrome.runtime.sendMessage(REFRESH_MESSAGE);
    if (isSnapshot(response)) return response;
    console.warn('[sidequest-mcp popup] the worker answered the refresh without a snapshot; listing directly');
  } catch (err) {
    console.warn('[sidequest-mcp popup] the worker did not answer the refresh; listing directly', err);
  }
  const snapshot = await fetchSnapshot(await readSnapshot());
  await writeSnapshot(snapshot);
  return snapshot;
}

async function requestRefresh(options: { keepNotice?: boolean } = {}): Promise<void> {
  refreshButton.disabled = true;
  try {
    const snapshot = await refreshThroughWorker();
    render(snapshot, 'live', options.keepNotice ?? false);
  } finally {
    refreshButton.disabled = false;
  }
}

async function init(): Promise<void> {
  refreshButton.addEventListener('click', () => void requestRefresh());
  const stored = await readSnapshot();
  if (stored !== null) render(stored, 'stored');
  else footerEl.textContent = 'checking the job store…';
  await requestRefresh();
}

init().catch((err: unknown) => {
  showNotice('error', [`The popup could not start: ${err instanceof Error ? err.message : String(err)}`]);
});
