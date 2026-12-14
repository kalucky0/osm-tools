const LATEST_RELEASE_URL = 'https://api.github.com/repos/kalucky0/osm-tools/releases/latest';

/** Compares dotted numeric versions such as `0.10.1`. */
export function isNewer(latest: string, current: string): boolean {
  const a = latest.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/** Returns the version of the latest GitHub release when it is newer than `current`. */
export async function findUpdate(current: string): Promise<string | null> {
  const response = await fetch(LATEST_RELEASE_URL);
  if (!response.ok) return null;
  const release: { tag_name: string } = await response.json();
  const latest = release.tag_name.replace(/^v/, '');
  return isNewer(latest, current) ? latest : null;
}
