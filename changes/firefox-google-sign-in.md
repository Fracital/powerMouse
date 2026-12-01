### Fixes

- In Firefox, Google sign-in through the proxy reaches the account's next
  step again instead of "This browser or app may not be secure". Two causes:
  - A page's `fetch(request)` with a POST Request went upstream with no body.
    The inject hands the Request on as the init of its routed fetch, and
    Firefox has no `Request.prototype.body`, so the init had no body member
    (since 12bcf25fa, 2026-11-17). Google's username lookup got 400 and showed
    "Something went wrong". In a realm without request streams, a Request that
    may carry a body now goes as its bytes. The Firefox smoke page posts a
    Request and compares the bytes with its native load.
  - The demo gave Firefox and Safari its Chrome identity (36e808278,
    2026-11-24), and Google's sign-in refused that Chrome over Gecko's
    JavaScript every time. The demo now gives the identity to Chromium-engine
    browsers only (`navigator.userAgentData` present). The others keep their
    own.
