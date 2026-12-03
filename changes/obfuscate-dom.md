### Demo and API

- Added an opt-in `obfuscateDom` boolean option to `ControllerInit` and
  `RemoteControllerInit` (off by default for normal browsing tabs). When
  enabled, STomp generates a per-session deterministic, reversible token key
  (`src/domObfuscate.ts`) and obfuscates `id`, `name`, `class` tokens, and
  `data-*` attribute names written to the real DOM across HTML parsing,
  `innerHTML`, `insertAdjacentHTML`, `document.write`, `setAttribute`,
  `id`, `name`, `className`, `classList`, and `dataset`, including nested
  `about:blank` and `srcdoc` frames. DOM reads, queries (`getElementById`,
  `getElementsByClassName`, `getElementsByName`, `querySelector`,
  `querySelectorAll`, `matches`, `closest`), `attributes`, `innerHTML`
  readback, CSS selectors in `<link rel="stylesheet">`, `<style>`, and
  `CSSStyleSheet.insertRule`, and STomp's built-in adblock cosmetic rules
  are virtualized transparently through a deferred part
  (`src/inject/dom/obfuscateDomHooks.ts`), adding no runtime overhead when
  disabled. Covered by `obfuscate-dom`.
