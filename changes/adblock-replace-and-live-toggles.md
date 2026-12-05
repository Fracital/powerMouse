### Demo and API

- **Adblock `'replace'` mode and live mode switching**: added `AdblockOptions.mode` (`'block' | 'replace'`), `maxSlots`, and `ControllerInit.onAdSlot` / `'adslot'` events (`AdSlotHandle` with `mount`, `reveal`, `collapse`) backed by a deferred closed-ShadowRoot slot engine (`src/inject/dom/adReplace.ts`) and private `ADBLOCK_PORT` `MessageChannel` so `controller.setAdblock(...)` tears down or restores overlays live without reloading.
- **Live zero-reload Proxy settings**: added `StompController.close()`, `RemoteController.close()`, and `releaseProfile()` (`src/profile.ts`) so toggling Tor, Block ads, and the new Upstream proxy input in the demo Proxy submenu all apply live without reloading the host page.
