### Fixes

- Resolve a dialed frame's bound real URL in `storeCall` (`src/server/extensions/webstore.ts`) and `clientOrigin` (`src/server/rewrites.ts`), so Chrome Web Store pages loaded in dialing mode can call `chrome.webstorePrivate` and `chrome.management` instead of getting 403 and greying out the "Add to Chrome" button.
