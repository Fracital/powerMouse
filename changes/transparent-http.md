### Transport

- Opt-in client-side transparent HTTP/S transport (`TransparentHttpTransport` and `TransportDescriptor.transparentDomains`) negotiating holyWisp Wisp v2 extension `0xE5` (`version=1`, `flags=0x03`) and routing only configured transparent domains over `CONNECT` stream type `0x04` using binary TLV framing, falling back to the base end-to-end encrypted transport when `0xE5` is unavailable or a host is closed with `0x48`.
