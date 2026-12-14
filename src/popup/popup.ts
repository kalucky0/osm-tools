import { findUpdate } from '../core/update';

const version = chrome.runtime.getManifest().version;
document.getElementById('version')!.textContent = `v${version}`;

findUpdate(version)
  .then((latest) => {
    if (!latest) return;
    document.getElementById('update-version')!.textContent = `v${latest}`;
    document.getElementById('update')!.hidden = false;
  })
  .catch(() => {});
