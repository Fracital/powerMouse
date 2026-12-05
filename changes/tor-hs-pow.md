### Transport

- **Tor v3 onion proof-of-work and HTTPS `.onion` support**: rebuilt `tor-js` (`0.4.4-fracital.2`) with `arti-client`'s `hs-pow-full` (Equi-X) feature and a cooperative `wasm32` PoW solver in `tor-hsclient` (`deploy/tor-js/patches/0002-hs-pow-full.patch`), raised the `.onion` stream-open timeout in `demo/public/tor-client/service.mjs` (`90s`) so Equi-X solves complete, and allowed self-signed TLS certificates strictly on `.onion` hosts in `demo/public/tor-client/transport.mjs` (clearnet stays WebPKI-validated).
