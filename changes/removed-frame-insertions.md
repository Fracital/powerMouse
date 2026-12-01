### Fixes

- krunker.io loads through the proxy again in Chrome and Brave. Its loader
  takes `appendChild` from an iframe it then removes, and appends the game's
  WebGL canvas and its `<style>` sheets through it. Two failures in the hooks
  of that removed frame's realm:
  - Inserting a node read an inert document of the page through a
    `<template>` made in the removed frame's document. Chrome gives a template
    in a document without a window no content, and reading `null`'s owner
    threw "Illegal invocation": the canvas was never added and the game page
    stayed blank. Such a document is inert itself and is now used as it is.
  - Rewriting an inserted sheet read the frame's base URL, which an
    about:blank document takes from its creator's client, found through its
    parent. A removed frame has no parent, so it threw "Outside directory".
    The client now keeps the creator that made it.
- The removed-frame test page appends a canvas and a `<style>` through a
  removed frame's `appendChild` and compares the result with its native load.
