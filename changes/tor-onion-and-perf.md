### Fixes

- Exempt `.onion` hosts from `ShieldsStore.httpsUpgrade` and `ShieldsStore.httpsOnly` (`src/server/shields.ts`), since Tor v3 onion services are already end-to-end encrypted and typically serve plain HTTP on port 80.

### Performance

- Batch `credit` and `written` acknowledgements in `demo/public/tor-client/streamPort.mjs` (every 16 chunks instead of per chunk) to halve SharedWorker IPC overhead on Tor streams, cap per-site Tor `Epoxy` WASM instances to `8` on low-spec devices (`<= 4` cores or `<= 4` GB RAM), and hoist `TextEncoder`/`TextDecoder` in `tor-client`.
