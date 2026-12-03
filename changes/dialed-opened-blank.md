### Fixes

- Opening an `about:blank` iframe or popup from a dialed document
  (`document.open()` or `document.write()`) no longer throws
  `Error: Outside directory`: the browser changes the child document's real
  address to its caller's call page (outside `config.directory`), so the
  child's `url`, `baseURL` and `location` fell through to `parseRoutedURL`
  and threw. On Roblox's login page (`roblox.com/login`), PerimeterX writes
  its "Press and hold" challenge into five `about:blank` iframes and caught
  that error (`C_7`), leaving the modal stuck on a spinner. A document whose
  address matches an ancestor creator's dialed call page now resolves to that
  creator's page URL (`#calledOwner` in `src/inject/dom/Client.ts`,
  `calledBase` in `src/inject/Client.ts`). `document-write` now runs a
  dialing round covering `document.open()` and `document.write()` into an
  `about:blank` child and checks its `location.href`, `document.URL` and
  `baseURI`.
