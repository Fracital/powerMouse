# stomp-webview

Native OS WebView shell for STomp. Uses WebKitGTK 4.1 on Linux, WebView2 on Windows, and WKWebView on macOS to provide real browser rendering, JavaScript execution, native scrolling, browser navigation shortcuts, and headless screenshot/eval automation.

## Build (Linux)

Requires `webkit2gtk-4.1`, `gtk+-3.0`, and `cairo` development packages. If `libcurl` is installed (`pkg-config --exists libcurl`), the native pthread worker pool links against it automatically; otherwise it falls back to spawning `curl` with no extra mandatory dependencies.

```sh
make -C native/stomp-webview
```

## Usage

```sh
./native/stomp-webview/stomp-webview [options]
```

### Options

| Flag                      | Default                                   | Description                                                                        |
| ------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- |
| `--url <URL>`             | `http://127.0.0.1:8080/`                  | Initial URL to load                                                                |
| `--width <W>`             | `1280`                                    | Window width in pixels                                                             |
| `--height <H>`            | `800`                                     | Window height in pixels                                                            |
| `--title <STR>`           | `STomp`                                   | Initial window title (updates live from page title)                                |
| `--profile <DIR>`         | `~/.local/share/stomp/webview-profile`    | Persistent profile directory (data + cache)                                        |
| `--ephemeral`             | off                                       | Ephemeral context with no persistent storage                                       |
| `--devtools`              | off                                       | Open Web Inspector on startup                                                      |
| `--screenshot <PATH.png>` | off                                       | Load page, wait, save viewport PNG, exit                                           |
| `--eval <JS>`             | off                                       | Load page, wait, evaluate JS (supports Promises/async), print JSON to stdout, exit |
| `--wait-ms <MS>`          | `300` (automation) / `0` (GUI)            | Extra settle delay after load finishes                                             |
| `--wait-selector <CSS>`   | off                                       | Poll `document.querySelector(CSS)` before eval/screenshot                          |
| `--timeout-ms <MS>`       | `20000`                                   | Hard timeout in automation mode (exits 124 on timeout)                             |
| `--dump-console`          | off                                       | Forward `console.*`, `window.onerror`, and `unhandledrejection` to stderr          |
| `--driver`                | off                                       | Persistent newline-delimited JSON-RPC stdio automation mode (Linux WebKitGTK)      |
| `--headless`              | auto (`--driver`/`--eval`/`--screenshot`) | Render offscreen via `GtkOffscreenWindow` with zero visible OS windows             |
| `--headful`               | off                                       | Force a visible top-level OS window even in driver or automation mode              |
| `--enable-native-bridge`  | off                                       | Expose `window.__stompNative` on all top-level origins (default: loopback/local)   |

## GUI Controls

- Mouse Back / Forward side buttons (GDK buttons 8 and 9 on Linux, XBUTTON1/2 on Windows, buttons 3/4 on macOS)
- `Alt+Left` / `Alt+Right`: Back / Forward
- `F5` / `Ctrl+R`: Reload (`Ctrl+Shift+R`: reload bypassing cache)
- `F12` / `Ctrl+Shift+I`: Open Web Inspector
- `F11`: Toggle fullscreen
- `Ctrl+=` / `Ctrl+-` / `Ctrl+0`: Zoom in / out / reset

## Headless Automation (Linux)

Run under `xvfb-run` so WebKitGTK paints a full `width x height` viewport off-display:

```sh
xvfb-run -a ./native/stomp-webview/stomp-webview \
  --ephemeral \
  --url "http://127.0.0.1:8080/" \
  --wait-ms 500 \
  --screenshot /tmp/stomp.png

xvfb-run -a ./native/stomp-webview/stomp-webview \
  --ephemeral \
  --url "http://127.0.0.1:8080/" \
  --eval "document.title"
```

## Persistent Driver Mode (`--driver`)

Pass `--driver` (optionally with `--ephemeral` or `--profile <dir>`, `--width W`, `--height H`) to run a persistent newline-delimited JSON-RPC session over `stdin`/`stdout`.

On startup, once the WebView is realized, the driver prints a ready event:

```json
{ "event": "ready", "engine": "webkit2gtk", "width": 1280, "height": 800 }
```

Send one JSON object per line on `stdin` with an integer `id` and `cmd` name; each command responds with `{"id":<int>,"ok":true,"result":...}` or `{"id":<int>,"ok":false,"error":"..."}`:

- `goto`: `{"id":1,"cmd":"goto","url":"http://...","waitMs":0,"timeoutMs":20000}` -> `{"url":"...","title":"..."}`
- `eval`: `{"id":2,"cmd":"eval","js":"...","timeoutMs":15000}` -> JSON result (supports `async`/`Promise`)
- `click`: `{"id":3,"cmd":"click","selector":"..."}` -> `true`
- `fill`: `{"id":4,"cmd":"fill","selector":"...","value":"..."}` -> `true`
- `press`: `{"id":5,"cmd":"press","key":"Enter","selector":"..."}` -> `true`
- `waitSelector`: `{"id":6,"cmd":"waitSelector","selector":"...","timeoutMs":10000}` -> `true`
- `screenshot`: `{"id":7,"cmd":"screenshot","path":"/path/out.png"}` -> `{"path":"...","width":W,"height":H}`
- `content`: returns `document.documentElement.outerHTML`
- `title`: returns the current page title
- `url`: returns the current page URL
- `back` / `forward` / `reload`: navigates history or reloads, returns `true`
- `setViewport`: `{"id":8,"cmd":"setViewport","width":W,"height":H}` -> `{"width":W,"height":H}`
- `close`: responds `true` and exits cleanly (closing `stdin` also exits cleanly once queued commands finish)

Console output and uncaught page errors are emitted asynchronously without an `id`:

- `{"event":"console","level":"log|warn|error","text":"..."}`
- `{"event":"pageerror","text":"..."}`

## Native Thread Pool Bridge (`window.__stompNative`)

On Linux (WebKitGTK), `stomp-webview` starts a bounded pool of OS `pthread` workers (default `clamp(nproc, 2, 16)`, configurable via `STOMP_NATIVE_THREADS`) and injects a non-writable `window.__stompNative` object at document start on trusted loopback/local origins (or on all top-level origins when `--enable-native-bridge`, `--driver`, or automation mode is active).

- `window.__stompNative.version`: bridge version string (`"1.0"`)
- `window.__stompNative.stats()`: returns a Promise resolving to `{ threads, active, queued, completed, failed, rssKb, uptimeMs }`
- `window.__stompNative.runtime()`: reads local `holyWisp` `runtime.json` (`$XDG_RUNTIME_DIR/holywisp/runtime.json`, `/run/holywisp/runtime.json`, or `~/.local/state/holywisp/runtime.json`) on a worker thread and resolves to the manifest object or `null`
- `window.__stompNative.fetch({ url, method?, headers?, bodyBase64?, timeoutMs? })`: executes an HTTP/HTTPS/loopback request on a worker thread and resolves to `{ ok, status, finalUrl, contentType, headers, bodyBase64, elapsedMs, workerTid, error }`
- `window.__stompNative.batchFetch(requests[])`: fans out an array of fetch requests concurrently across OS worker threads and resolves to an array of fetch results in request order

## Platform Notes

- **Linux**: Built via `Makefile` against `webkit2gtk-4.1`, `gtk+-3.0`, and `cairo`.
- **Windows**: Conditional `#elif defined(_WIN32)` backend using the WebView2 C COM interface (`WebView2.h` + runtime `WebView2Loader.dll`).
- **macOS**: Conditional `#elif defined(__APPLE__)` backend using `WKWebView` (compiled as Objective-C with ARC via `make`).
