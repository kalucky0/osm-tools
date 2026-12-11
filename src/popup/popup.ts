declare const chrome:
  | { runtime?: { getManifest?: () => { version?: string } } }
  | undefined;

const versionEl = document.getElementById('version');
if (versionEl && typeof chrome !== 'undefined' && chrome.runtime?.getManifest) {
  const version = chrome.runtime.getManifest().version;
  if (version) {
    versionEl.textContent = `v${version}`;
  }
}
