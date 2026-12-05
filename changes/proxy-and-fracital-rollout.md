### Transport

- Add upstream proxy support (`TransportDescriptor.proxy` and `parseProxyConfig` / `parseWireGuardConfig`) for SOCKS5 (with optional RFC 1929 auth), SOCKS4/SOCKS4a, HTTP CONNECT, HTTPS CONNECT (TLS-in-TLS), and WireGuard config + pluggable tunnel module/bridge, blocking UDP on TCP-only proxies so traffic never leaks around the proxy.
- Allow sharing one transport worker and Wisp session across multiple `StompController` instances by passing a parent `StompController` or `parent.shareTransport()` `MessagePort` as `ControllerInit.transport`.

### Demo and API

- Extend `RequestRuleAction` with optional `body` and `contentType` for synthetic service worker responses, and evaluate host `RequestRule`s before the built-in WASM adblocker so host SDK shims win over filter lists.
- Add live `controller.setAdblock(enabled | AdblockOptions)` on `StompController` and `RemoteController` to lazily load/enable or disable the built-in blocker at runtime without reloading.
- Add `AdblockOptions.cosmetic?: boolean` so hosts can disable cosmetic hiding and scriptlets while keeping network blocking active.

### Performance

- Default `rewriteWorkers` to `1` on low-spec devices (`navigator.hardwareConcurrency <= 4` or `navigator.deviceMemory <= 4`) unless explicitly configured.
