import { fetchSnapshot, isRefreshMessage, readSnapshot, writeSnapshot, type Snapshot } from './host-client.ts';

/**
 * The module service worker (D030): keeps the toolbar badge current. A
 * `chrome.alarms` alarm fires every minute (the worker is suspended between
 * firings, so nothing lives in memory), on each firing the worker asks the
 * host for the awaiting-user list, stores the result under the one
 * `snapshot` key in `chrome.storage.local` and sets the badge to the number
 * of waiting jobs, empty when none, or `!` when the list failed. The popup
 * sends `{ type: 'refresh' }` to get the same list run at once and receives
 * the fresh snapshot as the response, so the badge and the popup never
 * disagree. No tab, no page and no network is ever touched.
 */

const ALARM_NAME = 'sidequest-mcp-refresh';
/** One minute: Chrome's documented minimum for a periodic alarm on every supported release (D034). */
const ALARM_PERIOD_MINUTES = 1;
/** Badge text after a failed list; the next alarm or popup open retries. */
const BADGE_FAILED = '!';
const BADGE_COLOR = '#1d4ed8';
const LOG_PREFIX = '[sidequest-mcp worker]';

/** The waiting count (with `+` when the host capped the list), empty for zero, `!` after a failure. */
function badgeTextFor(snapshot: Snapshot): string {
  if (snapshot.error !== null) return BADGE_FAILED;
  if (snapshot.jobs.length === 0) return '';
  return snapshot.truncated ? `${snapshot.jobs.length}+` : String(snapshot.jobs.length);
}

async function ensureAlarm(): Promise<void> {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (existing === undefined) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
  }
}

/** List, store, badge; returns the stored snapshot. Failures land in the snapshot, not in a throw. */
async function refresh(): Promise<Snapshot> {
  const snapshot = await fetchSnapshot(await readSnapshot());
  await writeSnapshot(snapshot);
  await chrome.action.setBadgeText({ text: badgeTextFor(snapshot) });
  if (snapshot.error !== null) {
    console.warn(`${LOG_PREFIX} list failed (${snapshot.error.kind}): ${snapshot.error.message}`);
  }
  return snapshot;
}

async function start(): Promise<void> {
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await ensureAlarm();
  await refresh();
}

chrome.runtime.onInstalled.addListener(() => {
  start().catch((err: unknown) => console.error(`${LOG_PREFIX} start after install failed`, err));
});

chrome.runtime.onStartup.addListener(() => {
  start().catch((err: unknown) => console.error(`${LOG_PREFIX} start after browser startup failed`, err));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  refresh().catch((err: unknown) => console.error(`${LOG_PREFIX} alarm refresh failed`, err));
});

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (response: Snapshot) => void) => {
  if (!isRefreshMessage(message)) return false;
  refresh().then(sendResponse, (err: unknown) => {
    console.error(`${LOG_PREFIX} refresh for the popup failed`, err);
    readSnapshot().then((stored) => {
      if (stored !== null) sendResponse(stored);
    });
  });
  // The response is sent asynchronously once the host has answered.
  return true;
});
