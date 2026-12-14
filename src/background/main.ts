import { findUpdate } from '../core/update';

const ALARM = 'check-update';

async function refreshBadge(): Promise<void> {
  const update = await findUpdate(chrome.runtime.getManifest().version);
  await chrome.action.setBadgeText({ text: update ? '↑' : '' });
}

// Chrome may drop alarms on browser restart, so create the alarm on startup too.
function start(): void {
  chrome.alarms.create(ALARM, { periodInMinutes: 6 * 60 });
  refreshBadge().catch(() => {});
}

chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) refreshBadge().catch(() => {});
});
