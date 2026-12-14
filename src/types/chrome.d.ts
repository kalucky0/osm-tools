// Only the extension APIs we use. Not available in the content script, which runs in the page's world.
declare namespace chrome {
  namespace runtime {
    function getManifest(): { version: string };
  }
}
