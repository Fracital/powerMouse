### Fixes

- A blob: worker of a dialed document (the demo's default, docs/dialing.md)
  is judged as the page that made it again: the page never told the service
  worker its blob: URLs, since the call page's client is no routed document,
  so every request of such a worker was of no known origin, and each CORS
  request to its own site failed with a network error. Cloudflare's
  challenge (kits4beats.com) runs its private access token probe in such a
  worker: the probe got a network error instead of its 401, and the
  challenge slowed down or looped. The page now tells the worker through its
  dialed document, which the worker knows by its call (`calledClient`,
  `bindCalled`). blob-worker-site runs a dialing round, which failed before
  ("Failed to fetch") and passes now.

### Performance

- A member call (`o[k](...)`) on an object the brand check finds no window
  skips the look for a held window, as a computed read already did, and the
  look itself asks the held set before it reads the window's document:
  through the protected demo the look cost 2 of 18 s of CPU in Cloudflare's
  challenge.
