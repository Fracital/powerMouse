# MDN Web API coverage sweep (Stomp)

Generated: 2026-12-15
Catalog: `@mdn/browser-compat-data` v8.1.13 (1134 interfaces, 7921 members)
Scanned directories: `src/realm`, `src/vdom`, `src/devtools` (32 source files)
Baseline scope: standard-track, non-deprecated, non-experimental, cross-browser baseline (Chrome + Firefox + Safari)

## Summary

| Metric | Value |
| --- | --- |
| Total MDN BCD catalog | 1134 interfaces / 7921 members |
| Scoped baseline standard Web APIs | 734 interfaces / 5040 members |
| Implemented interfaces (full + partial) | 243 / 734 (33.1%) |
| Full baseline interfaces | 162 |
| Partial baseline interfaces | 81 |
| Missing baseline interfaces | 491 |
| Implemented baseline members | 1852 / 5040 (36.7%) |
| Realm globals installed (`src/realm/StompRealm.ts`) | 18 (`EventSource`, `WebSocket`, `WebTransport`, `cancelAnimationFrame`, `clearInterval`, `clearTimeout`, `console`, `document`, `fetch`, `localStorage`, `location`, `queueMicrotask`, `requestAnimationFrame`, `self`, `sessionStorage`, `setInterval`, `setTimeout`, `window`) |
| CDP DevTools domains (`src/devtools/`) | 9 (`CSS`, `DOM`, `Extensions`, `Network`, `Page`, `Runtime`, `ServiceWorker`, `Storage`, `Target`) |

## Coverage by priority tier

| Tier | Categories | Interfaces | Interface % | Members | Member % |
| --- | --- | --- | --- | --- | --- |
| P0 | DOM, Events, Fetch & Network, URL & Encoding, Storage & Cookies, Window & Timers | 93 / 170 | 54.7% | 663 / 1537 | 43.1% |
| P1 | CSSOM & Styling, Observers, Streams, WebCrypto, HTML & Forms, Performance & Timing | 53 / 175 | 30.3% | 449 / 1178 | 38.1% |
| P2 | Canvas & Graphics, WebGL & WebGPU, Audio & Media, Workers & ServiceWorkers, Navigation & History, WebRTC & Sockets, Security & Permissions | 96 / 320 | 30% | 739 / 2180 | 33.9% |

## Coverage by MDN category

| Category | Interfaces | Interface % | Members | Member % | Top missing baseline interfaces |
| --- | --- | --- | --- | --- | --- |
| Audio & Media | 14 / 66 | 21.2% | 101 / 428 | 23.6% | `SpeechRecognition` (19), `SourceBuffer` (15), `VideoFrame` (15), `MediaSource` (14), `SpeechSynthesisUtterance` (14) |
| Canvas & Graphics | 34 / 105 | 32.4% | 223 / 639 | 34.9% | `OffscreenCanvasRenderingContext2D` (68), `SVGFEConvolveMatrixElement` (17), `SVGAnimationElement` (13), `SVGFECompositeElement` (12), `SVGFEDropShadowElement` (11) |
| CSSOM & Styling | 8 / 69 | 11.6% | 34 / 398 | 8.5% | `CSSPositionTryDescriptors` (70), `CSS` (67), `Animation` (25), `FontFace` (16), `FontFaceSet` (16) |
| DOM | 28 / 59 | 47.5% | 281 / 778 | 36.1% | `ElementInternals` (58), `PannerNode` (15), `TreeWalker` (11), `DOMQuad` (9), `XPathResult` (9) |
| Events | 30 / 44 | 68.2% | 171 / 214 | 79.9% | `Clipboard` (4), `ClipboardItem` (4), `DeviceMotionEvent` (4), `DeviceOrientationEvent` (4), `ToggleEvent` (4) |
| Fetch & Network | 10 / 16 | 62.5% | 48 / 152 | 31.6% | `XMLHttpRequest` (27), `Request` (24), `FormData` (11), `XMLHttpRequestUpload` (7), `FileReaderSync` (4) |
| HTML & Forms | 23 / 69 | 33.3% | 311 / 577 | 53.9% | `HTMLAreaElement` (21), `HTMLObjectElement` (15), `HTMLOutputElement` (13), `HTMLFieldSetElement` (11), `HTMLTrackElement` (8) |
| Navigation & History | 5 / 11 | 45.5% | 43 / 82 | 52.4% | `History` (8), `NavigationDestination` (6), `NavigationTransition` (5), `NavigationPreloadManager` (4), `NavigationActivation` (3) |
| Observers | 3 / 10 | 30% | 16 / 51 | 31.4% | `IntersectionObserver` (9), `IntersectionObserverEntry` (7), `PerformanceObserver` (5), `ResizeObserver` (4), `ResizeObserverEntry` (4) |
| Other | 1 / 69 | 1.4% | 1 / 145 | 0.7% | `Highlight` (12), `HighlightRegistry` (11), `CustomStateSet` (9), `ImageDecoder` (9), `LargestContentfulPaint` (9) |
| Performance & Timing | 4 / 9 | 44.4% | 18 / 68 | 26.5% | `PerformanceResourceTiming` (22), `PerformanceNavigationTiming` (11), `PerformanceEventTiming` (6), `PerformanceServerTiming` (4), `PerformancePaintTiming` (2) |
| Security & Permissions | 11 / 27 | 40.7% | 39 / 99 | 39.4% | `PublicKeyCredential` (10), `TrustedTypePolicyFactory` (9), `Gamepad` (7), `AuthenticatorAttestationResponse` (5), `CredentialsContainer` (4) |
| Storage & Cookies | 14 / 26 | 53.8% | 96 / 146 | 65.8% | `FileSystemDirectoryHandle` (7), `FileSystemEntry` (6), `FileSystemSyncAccessHandle` (6), `StorageManager` (4), `FileSystemDirectoryEntry` (3) |
| Streams | 12 / 15 | 80% | 51 / 65 | 78.5% | `ReadableByteStreamController` (5), `ReadableStreamBYOBReader` (5), `ReadableStreamBYOBRequest` (3) |
| URL & Encoding | 4 / 10 | 40% | 39 / 64 | 60.9% | `URLPattern` (12), `TextDecoderStream` (6), `TextEncoderStream` (4), `atob` (0), `btoa` (0) |
| WebCrypto | 3 / 3 | 100% | 19 / 19 | 100% | none |
| WebGL & WebGPU | 16 / 53 | 30.2% | 234 / 576 | 40.6% | `GPUSupportedLimits` (35), `GPUDevice` (25), `GPURenderPassEncoder` (20), `GPUCommandEncoder` (13), `GPURenderBundleEncoder` (13) |
| WebRTC & Sockets | 14 / 37 | 37.8% | 94 / 240 | 39.2% | `RTCStatsReport` (8), `RTCRtpTransceiver` (7), `WebTransportDatagramDuplexStream` (7), `RTCError` (6), `RTCIceTransport` (6) |
| Window & Timers | 7 / 15 | 46.7% | 28 / 183 | 15.3% | `Navigator` (37), `WorkerNavigator` (16), `VisualViewport` (9), `Screen` (7), `WindowClient` (4) |
| Workers & ServiceWorkers | 2 / 21 | 9.5% | 5 / 116 | 4.3% | `ServiceWorkerGlobalScope` (13), `ServiceWorkerRegistration` (12), `WorkerLocation` (10), `ServiceWorkerContainer` (9), `WorkerGlobalScope` (9) |

## Implemented interfaces and member gaps

| Interface | Category | Coverage | Source files | Sample missing baseline members |
| --- | --- | --- | --- | --- |
| `AnalyserNode` | DOM | 10/10 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `Attr` | DOM | 6/6 (100%) | `src/vdom/mdnDomCore.ts` | none |
| `AudioBuffer` | Audio & Media | 8/8 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `AudioDestinationNode` | Audio & Media | 1/1 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `AudioNode` | Audio & Media | 8/8 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `AudioParam` | Audio & Media | 10/10 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `BeforeUnloadEvent` | Events | 0/0 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `BiquadFilterNode` | DOM | 7/7 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `Blob` | Fetch & Network | 8/8 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `BlobEvent` | Events | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `ByteLengthQueuingStrategy` | Streams | 3/3 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `Cache` | Fetch & Network | 7/7 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `CacheStorage` | Fetch & Network | 5/5 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `CanvasGradient` | Canvas & Graphics | 1/1 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `CanvasPattern` | Canvas & Graphics | 1/1 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `clearInterval` | Window & Timers | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `clearTimeout` | Window & Timers | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `ClipboardEvent` | Events | 2/2 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `CloseEvent` | Events | 4/4 (100%) | `src/vdom/mdnEvents.ts` | none |
| `Comment` | DOM | 1/1 (100%) | `src/vdom/VirtualDOM.ts` | none |
| `CompressionStream` | Streams | 3/3 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `console` | Window & Timers | 19/19 (100%) | `src/realm/StompRealm.ts`, `src/realm/mdnWebPlatform.ts` | none |
| `CookieChangeEvent` | Storage & Cookies | 3/3 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `CountQueuingStrategy` | Streams | 3/3 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `Crypto` | WebCrypto | 3/3 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `CryptoKey` | WebCrypto | 4/4 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `CSSMediaRule` | CSSOM & Styling | 1/1 (100%) | `src/vdom/mdnCssomObservers.ts` | none |
| `CSSStyleDeclaration` | CSSOM & Styling | 8/8 (100%) | `src/vdom/VirtualDOM.ts`, `src/vdom/mdnCssomObservers.ts` | none |
| `CSSStyleSheet` | CSSOM & Styling | 7/7 (100%) | `src/vdom/mdnCssomObservers.ts` | none |
| `CustomElementRegistry` | DOM | 7/7 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `CustomEvent` | Events | 2/2 (100%) | `src/vdom/VirtualDOM.ts` | none |
| `DataTransfer` | Events | 10/10 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `DataTransferItem` | Events | 5/5 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `DataTransferItemList` | Events | 4/4 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `DecompressionStream` | Streams | 3/3 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `DOMMatrixReadOnly` | DOM | 45/45 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `DOMPointReadOnly` | DOM | 8/8 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `DOMRectReadOnly` | DOM | 11/11 (100%) | `src/vdom/mdnDomCore.ts` | none |
| `DOMStringList` | DOM | 3/3 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `DragEvent` | Events | 2/2 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `ErrorEvent` | Events | 6/6 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/vdom/mdnEvents.ts` | none |
| `Event` | Events | 15/15 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/vdom/VirtualDOM.ts` | none |
| `EventTarget` | Events | 4/4 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/vdom/VirtualDOM.ts` | none |
| `fetch` | Fetch & Network | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `File` | Fetch & Network | 4/4 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `FileList` | Fetch & Network | 2/2 (100%) | `src/realm/mdnWave3Platform.ts`, `src/vdom/mdnHtmlElements.ts` | none |
| `FocusEvent` | Events | 2/2 (100%) | `src/vdom/mdnEvents.ts` | none |
| `GainNode` | DOM | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `Geolocation` | Security & Permissions | 3/3 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `GeolocationCoordinates` | Security & Permissions | 8/8 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `GeolocationPosition` | Security & Permissions | 3/3 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `GeolocationPositionError` | Security & Permissions | 2/2 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `HashChangeEvent` | Events | 3/3 (100%) | `src/vdom/mdnEvents.ts` | none |
| `HTMLAnchorElement` | HTML & Forms | 21/21 (100%) | `src/vdom/mdnHtmlElements.ts` | none |
| `HTMLCollection` | DOM | 3/3 (100%) | `src/vdom/mdnDomCore.ts` | none |
| `HTMLDetailsElement` | HTML & Forms | 2/2 (100%) | `src/vdom/mdnHtmlElements.ts` | none |
| `HTMLTableElement` | HTML & Forms | 14/14 (100%) | `src/vdom/mdnHtmlElements.ts` | none |
| `IDBCursorWithValue` | Storage & Cookies | 1/1 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `IDBFactory` | Storage & Cookies | 4/4 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `IDBIndex` | Storage & Cookies | 13/13 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `IDBKeyRange` | Storage & Cookies | 9/9 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `IDBObjectStore` | Storage & Cookies | 20/20 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `IDBVersionChangeEvent` | Storage & Cookies | 3/3 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `ImageBitmap` | Canvas & Graphics | 3/3 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `ImageData` | Canvas & Graphics | 4/4 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `InputEvent` | Events | 6/6 (100%) | `src/vdom/mdnEvents.ts` | none |
| `KeyboardEvent` | Events | 11/11 (100%) | `src/vdom/mdnEvents.ts` | none |
| `Lock` | Security & Permissions | 2/2 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `LockManager` | Security & Permissions | 2/2 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `MediaList` | CSSOM & Styling | 6/6 (100%) | `src/vdom/mdnCssomObservers.ts` | none |
| `MediaQueryListEvent` | CSSOM & Styling | 3/3 (100%) | `src/vdom/mdnCssomObservers.ts` | none |
| `MediaStreamTrackEvent` | Audio & Media | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `MessageChannel` | WebRTC & Sockets | 3/3 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `MessageEvent` | Events | 6/6 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/realm/mdnStreamsCrypto.ts`, `src/vdom/mdnEvents.ts` | none |
| `MouseEvent` | Events | 23/23 (100%) | `src/vdom/mdnEvents.ts` | none |
| `MutationObserver` | Observers | 4/4 (100%) | `src/vdom/VirtualDOM.ts` | none |
| `NamedNodeMap` | DOM | 8/8 (100%) | `src/vdom/mdnDomCore.ts` | none |
| `NavigationCurrentEntryChangeEvent` | Navigation & History | 3/3 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `OfflineAudioCompletionEvent` | Audio & Media | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `OffscreenCanvas` | Canvas & Graphics | 6/6 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `OscillatorNode` | DOM | 5/5 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `PageTransitionEvent` | Events | 2/2 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `Path2D` | Canvas & Graphics | 12/12 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `PerformanceEntry` | Performance & Timing | 5/5 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `PerformanceMark` | Performance & Timing | 2/2 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `PerformanceMeasure` | Performance & Timing | 1/1 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `PeriodicWave` | Other | 1/1 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `Permissions` | Security & Permissions | 1/1 (100%) | `src/realm/mdnIndexedDbAndWorkers.ts` | none |
| `PointerEvent` | Events | 15/15 (100%) | `src/vdom/mdnEvents.ts` | none |
| `PopStateEvent` | Events | 3/3 (100%) | `src/vdom/mdnEvents.ts` | none |
| `ProgressEvent` | Events | 4/4 (100%) | `src/vdom/mdnEvents.ts` | none |
| `PromiseRejectionEvent` | Events | 3/3 (100%) | `src/vdom/mdnEvents.ts` | none |
| `queueMicrotask` | Window & Timers | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `Range` | DOM | 30/30 (100%) | `src/vdom/mdnDomCore.ts` | none |
| `ReadableStreamDefaultController` | Streams | 4/4 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `ReadableStreamDefaultReader` | Streams | 5/5 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `ReportingObserver` | Observers | 4/4 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `RTCDataChannelEvent` | WebRTC & Sockets | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `RTCIceCandidate` | WebRTC & Sockets | 16/16 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `RTCPeerConnectionIceEvent` | WebRTC & Sockets | 2/2 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `RTCSessionDescription` | WebRTC & Sockets | 3/3 (100%) | `src/realm/mdnWebAudioRtc.ts` | none |
| `SecurityPolicyViolationEvent` | Events | 13/13 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `Selection` | DOM | 25/25 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `setInterval` | Window & Timers | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `setTimeout` | Window & Timers | 0/0 (100%) | `src/realm/StompRealm.ts` | none |
| `Storage` | Storage & Cookies | 6/6 (100%) | `src/realm/environment.ts` | none |
| `StorageEvent` | Events | 6/6 (100%) | `src/vdom/mdnEvents.ts` | none |
| `SubmitEvent` | Events | 2/2 (100%) | `src/vdom/mdnEvents.ts` | none |
| `SubtleCrypto` | WebCrypto | 12/12 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `SVGAngle` | Canvas & Graphics | 6/6 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedLength` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedNumber` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedPreserveAspectRatio` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedRect` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedString` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGAnimatedTransformList` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGCircleElement` | Canvas & Graphics | 3/3 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGDefsElement` | Canvas & Graphics | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGGElement` | Canvas & Graphics | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGGeometryElement` | Canvas & Graphics | 5/5 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGGraphicsElement` | Canvas & Graphics | 6/6 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGLength` | Canvas & Graphics | 6/6 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGLineElement` | Canvas & Graphics | 4/4 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGNumber` | Canvas & Graphics | 1/1 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGPointList` | Canvas & Graphics | 9/9 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGPolygonElement` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGPreserveAspectRatio` | Canvas & Graphics | 2/2 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGRectElement` | Canvas & Graphics | 6/6 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGSVGElement` | Canvas & Graphics | 23/23 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGTextElement` | Canvas & Graphics | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGTransform` | Canvas & Graphics | 9/9 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGTransformList` | Canvas & Graphics | 11/11 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `SVGUseElement` | Canvas & Graphics | 5/5 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `TextDecoder` | URL & Encoding | 5/5 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `TextEncoder` | URL & Encoding | 4/4 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `TextMetrics` | Canvas & Graphics | 10/10 (100%) | `src/vdom/mdnCanvasGraphics.ts` | none |
| `TransformStream` | Streams | 3/3 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `TransformStreamDefaultController` | Streams | 4/4 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `UIEvent` | Events | 3/3 (100%) | `src/vdom/mdnEvents.ts` | none |
| `URL` | URL & Encoding | 19/19 (100%) | `src/realm/mdnWebPlatform.ts` | none |
| `ValidityState` | HTML & Forms | 11/11 (100%) | `src/vdom/mdnHtmlElements.ts` | none |
| `WakeLock` | Security & Permissions | 1/1 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `WakeLockSentinel` | Security & Permissions | 4/4 (100%) | `src/realm/mdnWave3Platform.ts` | none |
| `WebGLActiveInfo` | WebGL & WebGPU | 3/3 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLBuffer` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLFramebuffer` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLProgram` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLQuery` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLRenderbuffer` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLRenderingContext` | WebGL & WebGPU | 140/140 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLSampler` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLShader` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLShaderPrecisionFormat` | WebGL & WebGPU | 3/3 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLSync` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLTexture` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLTransformFeedback` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLUniformLocation` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WebGLVertexArrayObject` | WebGL & WebGPU | 0/0 (100%) | `src/vdom/mdnWebGlSvg.ts` | none |
| `WheelEvent` | Events | 5/5 (100%) | `src/vdom/mdnEvents.ts` | none |
| `WritableStream` | Streams | 5/5 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `WritableStreamDefaultController` | Streams | 2/2 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `WritableStreamDefaultWriter` | Streams | 8/8 (100%) | `src/realm/mdnStreamsCrypto.ts` | none |
| `CanvasRenderingContext2D` | Canvas & Graphics | 69/70 (98.6%) | `src/vdom/mdnCanvasGraphics.ts` | `drawFocusIfNeeded` |
| `HTMLFormElement` | HTML & Forms | 20/21 (95.2%) | `src/vdom/mdnHtmlElements.ts` | `formdata` |
| `ShadowRoot` | DOM | 16/17 (94.1%) | `src/vdom/mdnDomCore.ts` | `customElementRegistry` |
| `Location` | Navigation & History | 13/14 (92.9%) | `src/realm/StompRealm.ts`, `src/realm/environment.ts` | `ancestorOrigins` |
| `HTMLIFrameElement` | HTML & Forms | 12/13 (92.3%) | `src/vdom/mdnHtmlElements.ts` | `getSVGDocument` |
| `HTMLSelectElement` | HTML & Forms | 22/24 (91.7%) | `src/vdom/mdnHtmlElements.ts` | `labels`, `remove` |
| `IDBTransaction` | Storage & Cookies | 10/11 (90.9%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `complete` |
| `IDBCursor` | Storage & Cookies | 9/10 (90%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `continue` |
| `HTMLOptionElement` | HTML & Forms | 8/9 (88.9%) | `src/vdom/mdnHtmlElements.ts` | `Option` |
| `MediaRecorder` | Audio & Media | 16/18 (88.9%) | `src/realm/mdnWebAudioRtc.ts` | `dataavailable`, `error` |
| `MutationRecord` | Observers | 8/9 (88.9%) | `src/vdom/VirtualDOM.ts` | `attributeNamespace` |
| `ReadableStream` | Streams | 8/9 (88.9%) | `src/realm/mdnStreamsCrypto.ts` | `transferable` |
| `AudioBufferSourceNode` | Audio & Media | 7/8 (87.5%) | `src/realm/mdnWebAudioRtc.ts` | `start` |
| `HTMLTextAreaElement` | HTML & Forms | 28/32 (87.5%) | `src/vdom/mdnHtmlElements.ts` | `dirName`, `labels`, `selectionchange`, `setRangeText` |
| `IDBRequest` | Storage & Cookies | 6/7 (85.7%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `success` |
| `NavigationHistoryEntry` | Navigation & History | 6/7 (85.7%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `dispose` |
| `CSSStyleRule` | CSSOM & Styling | 5/6 (83.3%) | `src/vdom/mdnCssomObservers.ts` | `styleMap` |
| `MediaStream` | Audio & Media | 10/12 (83.3%) | `src/realm/mdnWebAudioRtc.ts` | `addtrack`, `removetrack` |
| `Navigation` | Navigation & History | 13/16 (81.3%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `currententrychange`, `navigateerror`, `navigatesuccess` |
| `HTMLImageElement` | HTML & Forms | 17/21 (81%) | `src/vdom/mdnHtmlElements.ts` | `Image`, `fetchPriority`, `x`, `y` |
| `AnimationEvent` | Events | 4/5 (80%) | `src/realm/mdnWave3Platform.ts` | `animation` |
| `CookieStore` | Storage & Cookies | 4/5 (80%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `change` |
| `HTMLSlotElement` | HTML & Forms | 4/5 (80%) | `src/vdom/mdnHtmlElements.ts` | `slotchange` |
| `IDBDatabase` | Storage & Cookies | 8/10 (80%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `abort`, `versionchange` |
| `MediaStreamTrack` | Audio & Media | 12/15 (80%) | `src/realm/mdnWebAudioRtc.ts` | `ended`, `mute`, `unmute` |
| `OfflineAudioContext` | Audio & Media | 4/5 (80%) | `src/realm/mdnWebAudioRtc.ts` | `complete` |
| `RTCTrackEvent` | WebRTC & Sockets | 4/5 (80%) | `src/realm/mdnWebAudioRtc.ts` | `transceiver` |
| `TransitionEvent` | Events | 4/5 (80%) | `src/realm/mdnWave3Platform.ts` | `animation` |
| `Notification` | Security & Permissions | 11/14 (78.6%) | `src/realm/mdnWave3Platform.ts` | `click`, `error`, `show` |
| `URLSearchParams` | URL & Encoding | 11/14 (78.6%) | `src/realm/mdnWebPlatform.ts` | `entries`, `keys`, `values` |
| `HTMLButtonElement` | HTML & Forms | 16/21 (76.2%) | `src/vdom/mdnHtmlElements.ts` | `command`, `commandForElement`, `labels`, `popoverTargetAction`, `popoverTargetElement` |
| `HTMLStyleElement` | HTML & Forms | 3/4 (75%) | `src/vdom/mdnHtmlElements.ts` | `blocking` |
| `FileReader` | Fetch & Network | 10/14 (71.4%) | `src/realm/mdnWave3Platform.ts` | `load`, `loadend`, `loadstart`, `progress` |
| `HTMLScriptElement` | HTML & Forms | 10/14 (71.4%) | `src/vdom/mdnHtmlElements.ts` | `blocking`, `fetchPriority`, `innerText`, `textContent` |
| `AudioContext` | Audio & Media | 7/10 (70%) | `src/realm/mdnWebAudioRtc.ts` | `createMediaElementSource`, `createMediaStreamDestination`, `createMediaStreamSource` |
| `HTMLInputElement` | HTML & Forms | 42/60 (70%) | `src/vdom/mdnHtmlElements.ts` | `cancel`, `dirName`, `formEnctype`, `height`, `invalid`, `labels`, `list`, `popoverTargetAction` (+10 more) |
| `RTCDataChannel` | WebRTC & Sockets | 14/20 (70%) | `src/realm/mdnWebAudioRtc.ts` | `bufferedamountlow`, `closing`, `error`, `message`, `open`, `transferable` |
| `RTCPeerConnection` | WebRTC & Sockets | 27/40 (67.5%) | `src/realm/mdnWebAudioRtc.ts` | `addTransceiver`, `connectionstatechange`, `datachannel`, `generateCertificate`, `getTransceivers`, `icecandidate`, `icecandidateerror`, `iceconnectionstatechange` (+5 more) |
| `AudioScheduledSourceNode` | Audio & Media | 2/3 (66.7%) | `src/realm/mdnWebAudioRtc.ts` | `ended` |
| `BroadcastChannel` | WebRTC & Sockets | 4/6 (66.7%) | `src/realm/mdnStreamsCrypto.ts` | `message`, `messageerror` |
| `CSSRule` | CSSOM & Styling | 2/3 (66.7%) | `src/vdom/mdnCssomObservers.ts` | `cssText` |
| `HTMLDialogElement` | HTML & Forms | 6/9 (66.7%) | `src/vdom/mdnHtmlElements.ts` | `cancel`, `closedBy`, `requestClose` |
| `MediaQueryList` | CSSOM & Styling | 2/3 (66.7%) | `src/vdom/mdnCssomObservers.ts` | `change` |
| `Performance` | Performance & Timing | 10/15 (66.7%) | `src/realm/mdnWebPlatform.ts` | `clearResourceTimings`, `eventCounts`, `interactionCount`, `resourcetimingbufferfull`, `setResourceTimingBufferSize` |
| `PermissionStatus` | Security & Permissions | 2/3 (66.7%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `change` |
| `SharedWorker` | Workers & ServiceWorkers | 2/3 (66.7%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `error` |
| `HTMLLinkElement` | HTML & Forms | 11/17 (64.7%) | `src/vdom/mdnHtmlElements.ts` | `blocking`, `fetchPriority`, `hreflang`, `imageSizes`, `imageSrcset`, `sizes` |
| `HTMLCanvasElement` | HTML & Forms | 6/10 (60%) | `src/vdom/mdnCanvasGraphics.ts` | `captureStream`, `webglcontextcreationerror`, `webglcontextlost`, `webglcontextrestored` |
| `MessagePort` | WebRTC & Sockets | 3/5 (60%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/realm/mdnStreamsCrypto.ts` | `message`, `messageerror` |
| `RTCRtpSender` | WebRTC & Sockets | 6/10 (60%) | `src/realm/mdnWebAudioRtc.ts` | `dtmf`, `getCapabilities`, `transform`, `transport` |
| `Worker` | Workers & ServiceWorkers | 3/5 (60%) | `src/realm/mdnIndexedDbAndWorkers.ts`, `src/vdom/WorkerPool.ts` | `error`, `message` |
| `SVGElement` | Canvas & Graphics | 7/12 (58.3%) | `src/vdom/mdnHtmlElements.ts` | `attributeStyleMap`, `dataset`, `error`, `load`, `style` |
| `NavigateEvent` | Navigation & History | 8/14 (57.1%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `downloadRequest`, `formData`, `hasUAVisualTransition`, `scroll`, `signal`, `sourceElement` |
| `DOMTokenList` | DOM | 9/16 (56.3%) | `src/vdom/VirtualDOM.ts` | `entries`, `forEach`, `keys`, `remove_duplicates`, `supports`, `trim_whitespace`, `values` |
| `RTCRtpReceiver` | WebRTC & Sockets | 5/9 (55.6%) | `src/realm/mdnWebAudioRtc.ts` | `getCapabilities`, `jitterBufferTarget`, `transform`, `transport` |
| `HTMLElement` | HTML & Forms | 24/48 (50%) | `src/vdom/VirtualDOM.ts`, `src/vdom/mdnHtmlElements.ts` | `attachInternals`, `attributeStyleMap`, `autocorrect`, `beforetoggle`, `change`, `command`, `drag`, `dragend` (+16 more) |
| `Node` | DOM | 15/30 (50%) | `src/vdom/VirtualDOM.ts` | `baseURI`, `cloneNode`, `compareDocumentPosition`, `getRootNode`, `isDefaultNamespace`, `isEqualNode`, `isSameNode`, `lookupNamespaceURI` (+7 more) |
| `NodeList` | DOM | 3/6 (50%) | `src/vdom/mdnDomCore.ts` | `entries`, `keys`, `values` |
| `BaseAudioContext` | Audio & Media | 12/25 (48%) | `src/realm/mdnWebAudioRtc.ts` | `audioWorklet`, `createChannelMerger`, `createChannelSplitter`, `createConstantSource`, `createConvolver`, `createDelay`, `createDynamicsCompressor`, `createIIRFilter` (+5 more) |
| `HTMLVideoElement` | HTML & Forms | 6/13 (46.2%) | `src/vdom/mdnHtmlElements.ts` | `cancelVideoFrameCallback`, `enterpictureinpicture`, `getVideoPlaybackQuality`, `leavepictureinpicture`, `requestPictureInPicture`, `requestVideoFrameCallback`, `resize` |
| `HTMLMediaElement` | HTML & Forms | 27/59 (45.8%) | `src/vdom/mdnHtmlElements.ts` | `abort`, `addTextTrack`, `buffered`, `canplay`, `canplaythrough`, `durationchange`, `emptied`, `encrypted` (+24 more) |
| `Response` | Fetch & Network | 8/20 (40%) | `src/realm/StompRealm.ts` | `Response`, `blob`, `body`, `bodyUsed`, `bytes`, `clone`, `error`, `formData` (+4 more) |
| `WebGL2RenderingContext` | WebGL & WebGPU | 88/228 (38.6%) | `src/vdom/mdnWebGlSvg.ts` | `activeTexture`, `attachShader`, `bindAttribLocation`, `bindBuffer`, `bindFramebuffer`, `bindRenderbuffer`, `bindTexture`, `blendColor` (+132 more) |
| `DOMMatrix` | DOM | 13/38 (34.2%) | `src/vdom/mdnCanvasGraphics.ts` | `a`, `b`, `c`, `d`, `e`, `f`, `fromFloat32Array`, `fromFloat64Array` (+17 more) |
| `DOMException` | DOM | 1/3 (33.3%) | `src/realm/mdnWebPlatform.ts`, `src/vdom/mdnDomCore.ts` | `message`, `name` |
| `DocumentFragment` | DOM | 3/11 (27.3%) | `src/vdom/VirtualDOM.ts` | `append`, `childElementCount`, `children`, `firstElementChild`, `getElementById`, `lastElementChild`, `prepend`, `replaceChildren` |
| `EventSource` | Fetch & Network | 2/8 (25%) | `src/realm/StompRealm.ts` | `error`, `message`, `open`, `readyState`, `url`, `withCredentials` |
| `Text` | DOM | 1/4 (25%) | `src/vdom/VirtualDOM.ts` | `assignedSlot`, `splitText`, `wholeText` |
| `WebSocket` | WebRTC & Sockets | 3/13 (23.1%) | `src/realm/StompRealm.ts` | `binaryType`, `bufferedAmount`, `error`, `extensions`, `message`, `open`, `protocol`, `readyState` (+2 more) |
| `Headers` | Fetch & Network | 2/11 (18.2%) | `src/realm/StompRealm.ts` | `Headers`, `append`, `delete`, `entries`, `forEach`, `getSetCookie`, `keys`, `set` (+1 more) |
| `Document` | DOM | 17/100 (17%) | `src/realm/StompRealm.ts`, `src/vdom/VirtualDOM.ts` | `DOMContentLoaded`, `URL`, `activeElement`, `activeViewTransition`, `adoptNode`, `adoptedStyleSheets`, `append`, `ariaNotify` (+75 more) |
| `DOMPoint` | DOM | 1/6 (16.7%) | `src/vdom/mdnCanvasGraphics.ts` | `fromPoint`, `w`, `x`, `y`, `z` |
| `DOMRect` | DOM | 1/6 (16.7%) | `src/vdom/mdnDomCore.ts` | `fromRect`, `height`, `width`, `x`, `y` |
| `CharacterData` | DOM | 2/13 (15.4%) | `src/vdom/VirtualDOM.ts` | `after`, `appendData`, `before`, `deleteData`, `insertData`, `length`, `nextElementSibling`, `previousElementSibling` (+3 more) |
| `Element` | DOM | 28/183 (15.3%) | `src/vdom/VirtualDOM.ts` | `after`, `animate`, `animationcancel`, `animationend`, `animationiteration`, `animationstart`, `append`, `ariaActiveDescendantElement` (+147 more) |
| `HTMLTemplateElement` | HTML & Forms | 1/7 (14.3%) | `src/vdom/mdnHtmlElements.ts` | `shadowRootClonable`, `shadowRootCustomElementRegistry`, `shadowRootDelegatesFocus`, `shadowRootMode`, `shadowRootSerializable`, `shadowRootSlotAssignment` |
| `Window` | Window & Timers | 9/88 (10.2%) | `src/realm/StompRealm.ts`, `src/vdom/OfflineBrowser.ts` | `afterprint`, `alert`, `beforeprint`, `beforeunload`, `blur`, `close`, `closed`, `confirm` (+71 more) |
| `WebTransport` | WebRTC & Sockets | 2/20 (10%) | `src/realm/StompRealm.ts` | `anticipatedConcurrentIncomingBidirectionalStreams`, `anticipatedConcurrentIncomingUnidirectionalStreams`, `closed`, `congestionControl`, `createBidirectionalStream`, `createSendGroup`, `createUnidirectionalStream`, `datagrams` (+10 more) |
| `HTMLAudioElement` | HTML & Forms | 0/1 (0%) | `src/vdom/mdnHtmlElements.ts` | `Audio` |
| `IDBOpenDBRequest` | Storage & Cookies | 0/2 (0%) | `src/realm/mdnIndexedDbAndWorkers.ts` | `blocked`, `upgradeneeded` |
| `SVGPathElement` | Canvas & Graphics | 0/3 (0%) | `src/vdom/mdnWebGlSvg.ts` | `getPointAtLength`, `getTotalLength`, `pathLength` |

## Prioritized implementation batches

### P0 batches

#### P0-DOM-Core: Core DOM Completion (Document, Element, Node, ShadowRoot, Range, Parser)

- Categories: DOM
- Target files: `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 5 missing interfaces, 7 partial interfaces, 289 missing baseline members
- Partial interfaces to complete: `Document` (17/100, 17%), `Element` (28/183, 15.3%), `Node` (15/30, 50%), `ShadowRoot` (16/17, 94.1%), `DOMException` (1/3, 33.3%), `NodeList` (3/6, 50%), `DOMRect` (1/6, 16.7%)
- Missing interfaces to implement: `DOMParser` (2), `XMLSerializer` (2), `AbortController` (3), `AbortSignal` (7), `TreeWalker` (11)
- Done criteria: Expose VirtualDocument/VirtualElement/VirtualNode/ShadowRoot/Range/DOMParser/AbortController inside StompRealm with spec-compliant member coverage and pass unit tests.

#### P0-Events: DOM Event Subclasses & Dispatch Parity

- Categories: Events
- Target files: `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 0 missing interfaces, 0 partial interfaces, 0 missing baseline members
- Done criteria: Implement core Event constructors and properties (key/code, clientX/clientY, data/origin, reason/code) and register constructors on StompRealm globalThis.

#### P0-Fetch-URL: Fetch Platform Objects, URL, and Text Encoding

- Categories: Fetch & Network, URL & Encoding
- Target files: `src/realm/StompRealm.ts`, `src/realm/environment.ts`
- Focus gap: 6 missing interfaces, 3 partial interfaces, 86 missing baseline members
- Partial interfaces to complete: `Headers` (2/11, 18.2%), `Response` (8/20, 40%), `URLSearchParams` (11/14, 78.6%)
- Missing interfaces to implement: `Request` (24), `FormData` (11), `XMLHttpRequest` (27), `atob` (0), `btoa` (0), `structuredClone` (0)
- Done criteria: Replace minimal Response/Headers stubs with full Headers/Request/Response/Blob/FormData classes, expose URL/URLSearchParams/TextEncoder/TextDecoder/atob/btoa/structuredClone in realm.

#### P0-Storage-Window: Storage, Cookies, IndexedDB, and Window Globals

- Categories: Storage & Cookies, Window & Timers
- Target files: `src/realm/environment.ts`, `src/realm/StompRealm.ts`
- Focus gap: 4 missing interfaces, 4 partial interfaces, 131 missing baseline members
- Partial interfaces to complete: `Window` (9/88, 10.2%), `IDBDatabase` (8/10, 80%), `IDBTransaction` (10/11, 90.9%), `IDBRequest` (6/7, 85.7%)
- Missing interfaces to implement: `Navigator` (37), `Screen` (7), `StorageManager` (4), `reportError` (0)
- Done criteria: Complete Window/Navigator/Screen/console surface, wire StorageEvent on storage mutations, and provide partitioned virtual IndexedDB facade.

### P1 batches

#### P1-CSSOM: CSSOM Rules, Computed Styles, and Media Queries

- Categories: CSSOM & Styling
- Target files: `src/vdom/ScopedCSS.ts`, `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 4 missing interfaces, 3 partial interfaces, 104 missing baseline members
- Partial interfaces to complete: `CSSRule` (2/3, 66.7%), `CSSStyleRule` (5/6, 83.3%), `MediaQueryList` (2/3, 66.7%)
- Missing interfaces to implement: `CSS` (67), `StyleSheetList` (2), `FontFace` (16), `FontFaceSet` (16)
- Done criteria: Expose getComputedStyle(), matchMedia(), CSS.supports/escape, and live CSSStyleSheet/CSSRule inspection backed by ScopedStyleEngine.

#### P1-Observers: Observers (Intersection, Resize, Performance, Reporting)

- Categories: Observers
- Target files: `src/vdom/VirtualDOM.ts`, `src/vdom/MutationRing.ts`, `src/realm/StompRealm.ts`
- Focus gap: 6 missing interfaces, 1 partial interfaces, 33 missing baseline members
- Partial interfaces to complete: `MutationRecord` (8/9, 88.9%)
- Missing interfaces to implement: `IntersectionObserver` (9), `IntersectionObserverEntry` (7), `ResizeObserver` (4), `ResizeObserverEntry` (4), `PerformanceObserver` (5), `PerformanceObserverEntryList` (3)
- Done criteria: Expose MutationObserver in realm and add IntersectionObserver/ResizeObserver backed by LayoutGeometryCache plus PerformanceObserver.

#### P1-Streams: WHATWG Streams and Compression

- Categories: Streams
- Target files: `src/realm/StompRealm.ts`, `src/realm/environment.ts`
- Focus gap: 0 missing interfaces, 1 partial interfaces, 1 missing baseline members
- Partial interfaces to complete: `ReadableStream` (8/9, 88.9%)
- Done criteria: Expose spec-compliant ReadableStream/WritableStream/TransformStream and wire Response.body as a real ReadableStream.

#### P1-WebCrypto: Web Crypto API (Crypto, SubtleCrypto, CryptoKey)

- Categories: WebCrypto
- Target files: `src/realm/StompRealm.ts`, `src/realm/environment.ts`
- Focus gap: 0 missing interfaces, 0 partial interfaces, 0 missing baseline members
- Done criteria: Expose virtualized crypto.getRandomValues, crypto.randomUUID, and SubtleCrypto (digest, sign, verify, encrypt, decrypt, importKey, generateKey) in secure contexts.

#### P1-HTML-Performance: Core HTML Element Subclasses and Performance Timing

- Categories: HTML & Forms, Performance & Timing
- Target files: `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 2 missing interfaces, 11 partial interfaces, 107 missing baseline members
- Partial interfaces to complete: `HTMLElement` (24/48, 50%), `HTMLInputElement` (42/60, 70%), `HTMLFormElement` (20/21, 95.2%), `HTMLImageElement` (17/21, 81%), `HTMLScriptElement` (10/14, 71.4%), `HTMLIFrameElement` (12/13, 92.3%), `HTMLTemplateElement` (1/7, 14.3%), `HTMLButtonElement` (16/21, 76.2%), `HTMLSelectElement` (22/24, 91.7%), `HTMLTextAreaElement` (28/32, 87.5%), `Performance` (10/15, 66.7%)
- Missing interfaces to implement: `PerformanceNavigationTiming` (11), `PerformanceResourceTiming` (22)
- Done criteria: Provide reflected properties for common HTML element tags (form/input/anchor/script/iframe/template) and a realm-local Performance timeline.

### P2 batches

#### P2-Canvas-WebGL: Canvas 2D, OffscreenCanvas, and WebGL/WebGPU Surfaces

- Categories: Canvas & Graphics, WebGL & WebGPU
- Target files: `src/vdom/ViewportHost.ts`, `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 0 missing interfaces, 3 partial interfaces, 145 missing baseline members
- Partial interfaces to complete: `HTMLCanvasElement` (6/10, 60%), `CanvasRenderingContext2D` (69/70, 98.6%), `WebGL2RenderingContext` (88/228, 38.6%)
- Done criteria: Support Canvas 2D command recording or host ViewportHost bridge for HTMLCanvasElement/OffscreenCanvas and stub/proxy WebGL contexts.

#### P2-Audio-Media: Web Audio and HTML Media Elements

- Categories: Audio & Media
- Target files: `src/vdom/VirtualDOM.ts`, `src/realm/StompRealm.ts`
- Focus gap: 0 missing interfaces, 5 partial interfaces, 45 missing baseline members
- Partial interfaces to complete: `HTMLMediaElement` (27/59, 45.8%), `HTMLAudioElement` (0/1, 0%), `HTMLVideoElement` (6/13, 46.2%), `AudioContext` (7/10, 70%), `MediaStream` (10/12, 83.3%)
- Done criteria: Provide HTMLMediaElement playback state surface and virtualized AudioContext graph.

#### P2-Workers-Messaging: Workers, ServiceWorkers, and Cross-Context Messaging

- Categories: Workers & ServiceWorkers, WebRTC & Sockets
- Target files: `src/vdom/WorkerPool.ts`, `src/realm/StompRealm.ts`, `src/realm/environment.ts`
- Focus gap: 3 missing interfaces, 8 partial interfaces, 80 missing baseline members
- Partial interfaces to complete: `Worker` (3/5, 60%), `SharedWorker` (2/3, 66.7%), `BroadcastChannel` (4/6, 66.7%), `MessagePort` (3/5, 60%), `WebSocket` (3/13, 23.1%), `WebTransport` (2/20, 10%), `EventSource` (2/8, 25%), `RTCPeerConnection` (27/40, 67.5%)
- Missing interfaces to implement: `ServiceWorker` (5), `ServiceWorkerContainer` (9), `ServiceWorkerRegistration` (12)
- Done criteria: Expose guest Worker/MessageChannel/BroadcastChannel backed by WorkerPool and complete WebSocket/WebTransport/EventSource event and property surfaces.

#### P2-Navigation-Security: History, Navigation API, and Permissions/Credentials

- Categories: Navigation & History, Security & Permissions
- Target files: `src/realm/environment.ts`, `src/realm/StompRealm.ts`
- Focus gap: 2 missing interfaces, 4 partial interfaces, 18 missing baseline members
- Partial interfaces to complete: `Location` (13/14, 92.9%), `Navigation` (13/16, 81.3%), `NavigationHistoryEntry` (6/7, 85.7%), `PermissionStatus` (2/3, 66.7%)
- Missing interfaces to implement: `History` (8), `CredentialsContainer` (4)
- Done criteria: Implement History (pushState/replaceState/back/forward/go/state), complete Location, and expose partitioned Permissions/Credentials stubs.

## Reproducing this sweep via MCP

Run the stdio MCP server or regenerate the catalog and report:

```sh
node tools/mdn-mcp/update-catalog.mjs
node tools/mdn-mcp/generate-report.mjs
node tools/mdn-mcp/server.mjs
node --test tools/mdn-mcp/mdnMcp.test.mjs
```

Available MCP tools: `mdn_search`, `mdn_get_interface`, `mdn_audit_stomp`, `mdn_sweep_plan`.
