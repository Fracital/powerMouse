### Fixes

- A search on Google or DuckDuckGo in the protected demo no longer freezes the
  browser tab for good. Their results page adds an iframe of its own, and the
  host VM's check for proxied frames read that frame's `frameElement` through
  the proxy's hooks, which called back into the check without end. The check
  now reads `frameElement` and `parent` through the host's own getters and
  also leaves alone every frame nested inside a proxied tab or webview.
