// Tree-shakeable barrel export for Stomp Virtual DOM, Scoped CSS, MutationRing,
// ViewportHost, WorkerPool, and OfflineBrowser. Executes zero side effects on
// module import.

export {
	ClientCacheManifest,
	decodeDomSnapshotPayload,
	decodePageBundleFrame,
	decodePageBundleRequest,
	decodePageBundleStream,
	decodeStateHydratePayload,
	decodeTrailerPayload,
	decodeWasmHeapPayload,
	decodeWsHandoffPayload,
	deriveResponseKey,
	EdgeBundleClient,
	encodeDomSnapshotPayload,
	encodePageBundleFrame,
	encodePageBundleRequest,
	encodeStateHydratePayload,
	encodeTrailerPayload,
	encodeWasmHeapPayload,
	encodeWsHandoffPayload,
	ENTRY_DOM_SNAPSHOT,
	ENTRY_STATE_HYDRATE,
	ENTRY_WASM_HEAP,
	ENTRY_WS_HANDOFF,
	fnv1a64UrlHash,
	normalizeWsHandoffUrl,
	PageBundleStreamDecoder,
	pbBrotliSupported,
	PB_ALT_ENDPOINT,
	PB_DEFAULT_ENDPOINT,
	PB_DEFAULT_FLAGS,
	PB_ENCODING_BROTLI,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	PB_FLAG,
	PB_KEY_LEN,
	PB_MAX_REQ_BYTES,
	PB_RESP_XOR_MASK,
	PB_WIRE_VERSION,
	PB_WISP_EXT_TYPE,
	PB_WISP_STREAM_TYPE,
} from './EdgeBundleClient';
export type {
	CachedManifestRecord,
	DecodedPageBundleRequest,
	DomSnapshotPayload,
	EdgeBundleClientOptions,
	EncodedPageBundleRequest,
	PageBundleDecodeResult,
	PageBundleEntry,
	PageBundleEntryType,
	PageBundleRequestInput,
	PageBundleTrailerStats,
	PreloadedResourceCacheLike,
	SerializedPendingTimer,
	SsrExecutionStats,
	StateHydratePayload,
	WasmHeapWireListener,
	WasmHeapWirePayload,
	WispPageBundleStreamOptions,
	WispPageBundleTransport,
	WsHandoffFrame,
	WsHandoffPayload,
} from './EdgeBundleClient';
export {
	adoptWsHandoff,
	decodeClosePayload,
	encodeClosePayload,
	encodeHandoffWireFrame,
	HandoffWireStreamDecoder,
	WS_HANDOFF_OP_BINARY,
	WS_HANDOFF_OP_CLOSE,
	WS_HANDOFF_OP_PING,
	WS_HANDOFF_OP_PONG,
	WS_HANDOFF_OP_TEXT,
	WS_HANDOFF_PORT,
	WS_HANDOFF_SENTINEL_SUFFIX,
} from './wsHandoff';
export type {
	AdoptWsHandoffResult,
	DecodedHandoffWireFrame,
	OpenTcpStreamFn,
} from './wsHandoff';

export {
	compileJsToWasm,
	createVirtualDomWasmHost,
	formatWasmStackTrace,
	getWasmClosureHandle,
	hashWasmModuleUrl,
	initJs2Wasm,
	restoreWasmRuntime,
	runWasmRuntime,
	snapshotWasmRuntime,
} from './JsToWasm';
export type {
	CompiledWasmModule,
	CompileJsToWasmOptions,
	VirtualDomWasmHostOptions,
	WasmClosureHandle,
	WasmDebugFunctionInfo,
	WasmDebugInfo,
	WasmDebugLocation,
	WasmDomHost,
	WasmHeapSnapshot,
	WasmListenerRecord,
	WasmRuntimeExports,
	WasmRuntimeInstance,
	WasmShadowStackFrame,
} from './JsToWasm';

export {
	buildSsrNodeMap,
	installHeapSuspendRuntime,
	liftScopesForSuspend,
	resumeHeap,
	SSR_NODE_ID_ATTR,
	stampSsrNodeIds,
	STOMP_CLOSURE_META_KEY,
	STOMP_FN_SOURCES_KEY,
	STOMP_FN_TABLE_KEY,
	STOMP_MAKE_CLOSURE_KEY,
	STOMP_REGISTER_FN_KEY,
	STOMP_SCOPE_TAG_KEY,
	suspendHeap,
	SYM_CLOSURE,
} from './HeapSuspend';
export type {
	ClosureMeta,
	HeapObjectRecord,
	HeapValue,
	LiftScopesResult,
	ResumeHeapOptions,
	ResumeHeapResult,
	SerializedDomListener,
	SerializedHeapSnapshot,
	SerializedHeapTimer,
	SuspendHeapOptions,
	TrackedTimerRecord,
} from './HeapSuspend';

export {
	buildViewportRequestHeaders,
	computeSsrScriptKey,
	DEFAULT_SSR_BUDGET_MS,
	DEFAULT_SSR_MAX_HTML_BYTES,
	DEFAULT_SSR_VIEWPORT,
	DEFAULT_SUBRESOURCE_MAX_WORKERS,
	fetchSubresourcesFast,
	hydrateResumableState,
	parseViewportRequestHeaders,
	renderPageServerSide,
	safeJsonClone,
	selectSrcsetCandidate,
} from './ResumableRuntime';
export type {
	FastSubresourceFetchResult,
	FastSubresourceTask,
	ServerRenderOptions,
	ServerRenderResult,
	ServerSubresourceRecord,
	SsrViewportConfig,
} from './ResumableRuntime';

export {
	complexSpecificity,
	computeSpecificity,
	matchCompound,
	matchesComplex,
	matchesNth,
	matchesParsedList,
	matchesSelector,
	maxSpecificity,
	parseNthExpr,
	parseSelectorList,
} from './SelectorEngine';
export type {
	AttrOperator,
	AttrSelector,
	Combinator,
	ComplexSelector,
	CompoundSelector,
	NthExpr,
	PseudoSelector,
	SelectorElement,
	Specificity,
} from './SelectorEngine';

export {
	EVENT_PHASE,
	NODE_TYPE,
	parseHTMLDocument,
	parseHTMLFragment,
	serializeChildren,
	serializeNode,
	VirtualAnimation,
	VirtualComment,
	VirtualCustomEvent,
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualDocumentTimeline,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualKeyframeEffect,
	VirtualMutationObserver,
	VirtualNode,
	VirtualShadowRoot,
	VirtualStyleDeclaration,
	VirtualText,
	VirtualTokenList,
} from './VirtualDOM';
export type {
	AddEventListenerOptionsLike,
	DocumentMutationEvent,
	DocumentMutationSink,
	GeometryReader,
	StylePropertyEntry,
	VirtualCustomEventInit,
	VirtualDocumentOptions,
	VirtualDocumentTimelineOptions,
	VirtualDOMRect,
	VirtualEventInit,
	VirtualEventListener,
	VirtualKeyframeEffectOptions,
	VirtualMutationCallback,
	VirtualMutationObserverInit,
	VirtualMutationRecord,
} from './VirtualDOM';

export {
	buildHostResetCSS,
	initScopedCssWasm,
	initScopedCssWasmAsync,
	isScopedCssWasmReady,
	makeSafeCssPrefix,
	namespaceCustomPropertiesInValue,
	namespaceCustomPropertyName,
	parseDeclarations,
	parseStylesheet,
	remapRootSelector,
	resolveRootFontSizeForRem,
	rewriteCssUrls,
	scopeCSS,
	ScopedStyleEngine,
	scopeRemUnitsInValue,
	scopeViewportUnitsInValue,
	setScopedCssWasmEnabled,
} from './ScopedCSS';
export type {
	ComputedStyleResult,
	CSSAtRuleNode,
	CSSDeclaration,
	CSSRuleNode,
	CSSStyleRuleNode,
	HostResetCSSOptions,
	MatchedRule,
	ScopeCSSOptions,
	ScopedCSSResult,
	ViewportMediaEnv,
} from './ScopedCSS';

export {
	coalesceMutationBatch,
	decodeMutationBatch,
	decodeMutationCommand,
	encodeMutationBatch,
	encodeMutationCommand,
	LayoutGeometryCache,
	MUTATION_OP,
	MutationRing,
} from './MutationRing';
export type {
	LayoutGeometryCacheOptions,
	MutationCommand,
	MutationRingOptions,
	NodeGeometry,
} from './MutationRing';

export {
	bridgeDocumentToRing,
	registerStompViewportElement,
	ViewportHost,
} from './ViewportHost';
export type {
	ForwardedViewportEvent,
	HostDocumentLike,
	HostDOMElementLike,
	HostDOMNodeLike,
	HostDOMStyleLike,
	HostElementLike,
	HostInteractEvent,
	HostOverlayHandle,
	HostOverlayOptions,
	HostOverlayRect,
	HostShadowRootLike,
	MeasuredNodeLayout,
	ViewportHostOptions,
} from './ViewportHost';

export { WorkerPool } from './WorkerPool';
export type {
	MessagePortEventLike,
	MessagePortLike,
	PoolWorkerLike,
	PoolWorkerMessageEvent,
	SpawnChildFrameOptions,
	ThreadedFrameHandle,
	WorkerChannelLink,
	WorkerPoolOptions,
	WorkerPoolStats,
	WorkerTabHandle,
	WorkerTabState,
} from './WorkerPool';

export {
	decodeVdomHtmlTokens,
	getVdomCoreWasmModule,
	initVdomCoreWasm,
	isVdomCoreWasmReady,
	lz4CompressWasm,
	lz4DecompressWasm,
	preloadVdomCoreWasm,
	tokenizeHtmlWasm,
	VDOM_TOK_COMMENT,
	VDOM_TOK_DOCTYPE,
	VDOM_TOK_END_TAG,
	VDOM_TOK_START_TAG,
	VDOM_TOK_TEXT,
} from './vdomCoreWasm';
export type { VdomHtmlToken } from './vdomCoreWasm';
export { prewarmVdomWasmModules } from './wasmModules';
export {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	sendWireFrame,
	SYNC_LAYOUT_BUFFER_BYTES,
	SYNC_LAYOUT_HEADER_BYTES,
	SYNC_LAYOUT_IDX_LEN,
	SYNC_LAYOUT_IDX_STATE,
	SYNC_LAYOUT_STATE,
	WIRE_FLAG_HAS_PORTS,
	WIRE_FLAG_LZ4,
	WIRE_HEADER_BYTES,
	WIRE_MAGIC_0,
	WIRE_MAGIC_1,
	WIRE_OP,
	WIRE_VERSION,
} from './WireProtocol';
export type {
	WireEncodeOptions,
	WireFrame,
	WireMessageTarget,
	WireOpcode,
} from './WireProtocol';

export {
	createVirtualWindowHierarchy,
	FrameMessageRouter,
	VirtualFrameProxy,
} from './FrameBridge';
export type {
	FrameMessageListener,
	FrameMessageRouterOptions,
	FramePortEventLike,
	FramePortLike,
	FramePostMessageEvent,
	VirtualFrameProxyOptions,
	VirtualWindowHierarchy,
	VirtualWindowNodeSpec,
} from './FrameBridge';

export { VdomWorkerRuntime } from './vdomWorker';
export type {
	VdomPeerPayload,
	VdomWorkerDisposeMessage,
	VdomWorkerEvalMessage,
	VdomWorkerEventMessage,
	VdomWorkerInboundMessage,
	VdomWorkerInitMessage,
	VdomWorkerLoadHtmlMessage,
	VdomWorkerPortConnectMessage,
	VdomWorkerPostFn,
	VdomWorkerRuntimeOptions,
} from './vdomWorker';

export {
	buildShadowNavigationErrorHtml,
	createShadowFrame,
	DEFAULT_AD_RENDER_MODE,
	DEFAULT_RENDER_MODE,
	ShadowFrame,
} from './ShadowFrame';
export type {
	RenderMode,
	ShadowFrameChildRecord,
	ShadowFrameOptions,
	ShadowFrameWireStats,
} from './ShadowFrame';

export {
	createRestrictedLocationProxy,
	createRestrictedWindowProxy,
	createSecurityError,
} from './WindowProxy';
export type {
	RestrictedLocationProxy,
	RestrictedWindowProxyOptions,
} from './WindowProxy';

export {
	bindWorkerDomToRealm,
	installWorkerDomGlobals,
} from './WorkerDomBridge';
export type {
	CustomElementConstructorLike,
	IntersectionObserverEntryLike,
	IntersectionObserverInitLike,
	ResizeObserverEntryLike,
	WorkerDomBridgeHandle,
	WorkerDomBridgeOptions,
	WorkerOpenRequest,
} from './WorkerDomBridge';

export {
	installWorkerPlatformApis,
	VirtualMessageChannel,
} from './WorkerPlatformApis';
export type {
	WorkerPlatformApisHandle,
	WorkerPlatformApisOptions,
} from './WorkerPlatformApis';

export {
	installWorkerGraphicsMediaApis,
	registerMediaSourceObjectUrl,
	resolveMediaSourceByUrl,
	VirtualHTMLMediaElement,
	VirtualHTMLVideoElement,
	VirtualMediaSource,
	VirtualSourceBuffer,
} from './WorkerGraphicsMediaApis';
export type {
	WorkerGraphicsMediaApisHandle,
	WorkerGraphicsMediaApisOptions,
	WorkerMediaBridge,
} from './WorkerGraphicsMediaApis';

export { installWorkerBrowserParityApis } from './WorkerBrowserParityApis';
export type { BrowserParityContext } from './WorkerBrowserParityApis';

export { createVirtualPage } from './OfflineBrowser';
export type {
	VirtualFetchResponse,
	VirtualFetchTransport,
	VirtualPage,
	VirtualPageOptions,
} from './OfflineBrowser';

export {
	installNativeToString,
	markNative,
	markNativeObject,
	markNativePrototype,
	nativeToStringFor,
} from './nativeSpoof';

export { getRemoteSessionId, RemoteWorkerClient } from './remoteWorkerClient';
export type { RemoteWorkerClientOptions } from './remoteWorkerClient';
