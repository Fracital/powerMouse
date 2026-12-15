// Tree-shakeable barrel export for Stomp Virtual DOM, Scoped CSS, MutationRing,
// ViewportHost, WorkerPool, and OfflineBrowser. Executes zero side effects on
// module import.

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
	VirtualComment,
	VirtualCustomEvent,
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualMutationObserver,
	VirtualNode,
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
	VirtualDOMRect,
	VirtualEventInit,
	VirtualEventListener,
	VirtualMutationCallback,
	VirtualMutationObserverInit,
	VirtualMutationRecord,
} from './VirtualDOM';

export {
	buildHostResetCSS,
	makeSafeCssPrefix,
	namespaceCustomPropertiesInValue,
	namespaceCustomPropertyName,
	parseDeclarations,
	parseStylesheet,
	remapRootSelector,
	rewriteCssUrls,
	scopeCSS,
	ScopedStyleEngine,
	scopeViewportUnitsInValue,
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
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	lzCompress,
	lzDecompress,
	sendWireFrame,
	WIRE_FLAG_COMPRESSED,
	WIRE_FLAG_HAS_PORTS,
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
	createShadowFrame,
	DEFAULT_RENDER_MODE,
	ShadowFrame,
} from './ShadowFrame';
export type {
	RenderMode,
	ShadowFrameChildRecord,
	ShadowFrameOptions,
	ShadowFrameWireStats,
} from './ShadowFrame';

export { createVirtualPage } from './OfflineBrowser';
export type {
	VirtualFetchResponse,
	VirtualFetchTransport,
	VirtualPage,
	VirtualPageOptions,
} from './OfflineBrowser';
