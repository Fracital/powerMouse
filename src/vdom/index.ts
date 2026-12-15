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
	parseDeclarations,
	parseStylesheet,
	remapRootSelector,
	rewriteCssUrls,
	scopeCSS,
	ScopedStyleEngine,
} from './ScopedCSS';
export type {
	ComputedStyleResult,
	CSSAtRuleNode,
	CSSDeclaration,
	CSSRuleNode,
	CSSStyleRuleNode,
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
	HostShadowRootLike,
	ViewportHostOptions,
} from './ViewportHost';

export { WorkerPool } from './WorkerPool';
export type {
	PoolWorkerLike,
	WorkerPoolOptions,
	WorkerPoolStats,
	WorkerTabHandle,
	WorkerTabState,
} from './WorkerPool';

export { createVirtualPage } from './OfflineBrowser';
export type {
	VirtualFetchResponse,
	VirtualFetchTransport,
	VirtualPage,
	VirtualPageOptions,
} from './OfflineBrowser';
