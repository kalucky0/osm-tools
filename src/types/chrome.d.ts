// Only the extension APIs we use. Not available in the content script, which runs in the page's world.
declare namespace chrome {
  namespace runtime {
    function getManifest(): { version: string };
    const onInstalled: { addListener(callback: () => void): void };
    const onStartup: { addListener(callback: () => void): void };
  }
  namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
  }
  namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): Promise<void>;
    const onAlarm: { addListener(callback: (alarm: { name: string }) => void): void };
  }
}
