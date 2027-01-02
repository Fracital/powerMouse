// Isolated Virtual DOM implementation with HTML parsing/serialization, DOM
// events (capture/target/bubble), MutationObserver, classList, dataset, inline
// style, and strict per-document isolation.

import { markNative } from './nativeSpoof';
import {
	matchesParsedList,
	parseSelectorList,
	type SelectorElement,
} from './SelectorEngine';

const TITLE_TRIM_RE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;
const TITLE_WS_RUN_RE = /[\t\n\f\r ]+/g;

function isBlockGeomFallbackTag(tag: string): boolean {
	switch (tag) {
		case 'div':
		case 'section':
		case 'main':
		case 'article':
		case 'header':
		case 'footer':
		case 'nav':
		case 'aside':
		case 'ul':
		case 'ol':
		case 'li':
		case 'form':
		case 'figure':
		case 'figcaption':
		case 'p':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
			return true;
		default:
			return false;
	}
}

export const NODE_TYPE = {
	ELEMENT_NODE: 1,
	TEXT_NODE: 3,
	COMMENT_NODE: 8,
	DOCUMENT_NODE: 9,
	DOCUMENT_FRAGMENT_NODE: 11,
} as const;

export const EVENT_PHASE = {
	NONE: 0,
	CAPTURING_PHASE: 1,
	AT_TARGET: 2,
	BUBBLING_PHASE: 3,
} as const;

export interface VirtualEventInit {
	bubbles?: boolean;
	cancelable?: boolean;
	composed?: boolean;
}

const USE_NATIVE_WEAK_REF = (() => {
	try {
		return (
			typeof WeakRef === 'function' &&
			Function.prototype.toString.call(WeakRef).includes('[native code]')
		);
	} catch {
		return false;
	}
})();

export interface VirtualCustomEventInit<T = unknown> extends VirtualEventInit {
	detail?: T;
}

// ---------------------------------------------------------------------------
// Guest stack trace sanitization (shared by VirtualDOM, WorkerDomBridge, StompRealm)
// ---------------------------------------------------------------------------

export interface CallSiteLike {
	toString(): string;
}

const INTERNAL_STACK_PATTERN =
	/(?:vdomWorker(?:\.js)?|vdomWorkerOnMessage|VdomWorkerRuntime|WorkerDomBridge|WorkerPlatformApis|WorkerGraphicsMediaApis|StompRealm|VirtualDOM|VirtualEventTarget|ShadowFrame|__vdom_env__|__vdom_this__|__vdom_lex__|node:vm|node:internal|node_modules|ProxyCompartment|new Function|_invokeListeners|handleEventMessage|handleEval|handleMessage|handleLoadHtml|dispatchWireOpcode|runCompartment|runCompiled|compileRaw|evalRaw|compartmentEval|compartmentFunction|sanitizeGuestStackTrace|withScopedStackSanitizer|nativeSpoof|realm\.mjs|vdom\.mjs|\[eval\]-wrapper|\bdispatchEvent\b)/;

/** @internal */
export function isInternalStackFrame(line: string): boolean {
	return INTERNAL_STACK_PATTERN.test(line);
}

function findTopLevelComma(text: string): number {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 40) depth++;
		else if (ch === 41) {
			if (depth > 0) depth--;
		} else if (ch === 44 && depth === 0) {
			return i;
		}
	}
	return -1;
}

function unwrapEvalWrapper(line: string): string {
	const atIdx = line.indexOf('at ');
	if (atIdx < 0) return line;
	const prefix = line.slice(0, atIdx + 3);
	let rest = line.slice(atIdx + 3);
	if (rest.startsWith('eval at ')) {
		const commaIdx = findTopLevelComma(rest);
		if (commaIdx >= 0) {
			rest = rest.slice(commaIdx + 1).trim();
		}
		return prefix + rest;
	}
	const evalParenIdx = rest.indexOf('(eval at ');
	if (evalParenIdx >= 0) {
		const openParen = evalParenIdx;
		let depth = 0;
		let closeParen = -1;
		let lastTopComma = -1;
		for (let i = openParen; i < rest.length; i++) {
			const ch = rest.charCodeAt(i);
			if (ch === 40) depth++;
			else if (ch === 41) {
				depth--;
				if (depth === 0) {
					closeParen = i;
					break;
				}
			} else if (ch === 44 && depth === 1) {
				lastTopComma = i;
			}
		}
		if (closeParen > openParen && lastTopComma > openParen) {
			const innerLoc = rest.slice(lastTopComma + 1, closeParen).trim();
			const before = rest.slice(0, openParen);
			const after = rest.slice(closeParen + 1);
			rest = `${before}(${innerLoc})${after}`;
		}
	}
	return prefix + rest;
}

const STOMP_EVAL_RE = /stomp-(?:shadow|realm)[^:\s)]*:eval\.js/g;
const VM_LOCATION_RE = /\bVM\d+(?=[:)\s]|$)/g;
const BRACKET_EVAL_RE = /(^|[\s(])\[eval\](?=[:)\s]|$)/g;
const PAREN_EVAL_RE = /(\()eval(?=[:)])/g;
const AT_EVAL_COLON_RE = /^(\s*at\s+)eval(?=:)/;
const AT_EVAL_PAREN_RE = /^(\s*at\s+)eval\s+\(([^)]+)\)$/;

const MAX_STACK_RAW_CHARS = 65536;
const MAX_STACK_LINES = 200;
const MAX_STACK_LINE_CHARS = 2048;
const MAX_STACK_CACHE_ENTRIES = 32;
const MAX_STACK_CACHE_KEY_CHARS = 8192;

let cachedStackPageUrl = '';
const sanitizedStackCache = new Map<string, string>();

function joinSpace(arr: readonly string[]): string {
	const len = arr.length;
	if (len === 0) return '';
	if (len === 1) return arr[0];
	if (len === 2) return `${arr[0]} ${arr[1]}`;
	let out = arr[0];
	for (let i = 1; i < len; i++) out += ' ' + arr[i];
	return out;
}

function isStackFrameLine(line: string): boolean {
	const len = line.length;
	let i = 0;
	while (i < len && line.charCodeAt(i) <= 32) i++;
	if (i + 3 > len) return false;
	return (
		line.charCodeAt(i) === 97 &&
		line.charCodeAt(i + 1) === 116 &&
		line.charCodeAt(i + 2) <= 32
	);
}

function replaceLiteral(
	str: string,
	needle: string,
	replacement: string,
): string {
	let idx = str.indexOf(needle);
	if (idx < 0) return str;
	let out = '';
	let pos = 0;
	const needleLen = needle.length;
	while (idx >= 0) {
		out += str.slice(pos, idx) + replacement;
		pos = idx + needleLen;
		idx = str.indexOf(needle, pos);
	}
	return pos < str.length ? out + str.slice(pos) : out;
}

function remapGuestLocation(line: string, pageUrl: string): string {
	let out = line;
	if (out.indexOf('<anonymous>') >= 0) {
		out = replaceLiteral(out, '<anonymous>', pageUrl);
	}
	if (out.indexOf('stomp-') >= 0) {
		if (out.indexOf(':eval.js') >= 0) {
			STOMP_EVAL_RE.lastIndex = 0;
			out = out.replace(STOMP_EVAL_RE, pageUrl);
		}
		if (out.indexOf('stomp-realm.js') >= 0) {
			out = replaceLiteral(out, 'stomp-realm.js', pageUrl);
		}
	}
	if (out.indexOf('VM') >= 0) {
		VM_LOCATION_RE.lastIndex = 0;
		out = out.replace(VM_LOCATION_RE, pageUrl);
	}
	if (out.indexOf('eval') >= 0) {
		if (out.indexOf('[eval]') >= 0) {
			BRACKET_EVAL_RE.lastIndex = 0;
			out = out.replace(BRACKET_EVAL_RE, `$1${pageUrl}`);
		}
		if (out.indexOf('(eval') >= 0) {
			PAREN_EVAL_RE.lastIndex = 0;
			out = out.replace(PAREN_EVAL_RE, `$1${pageUrl}`);
		}
		if (out.indexOf('eval:') >= 0) {
			out = out.replace(AT_EVAL_COLON_RE, `$1${pageUrl}`);
		}
		if (out.indexOf('(') >= 0) {
			out = out.replace(AT_EVAL_PAREN_RE, '$1$2');
		}
	}
	return out;
}

/** @internal */
export function sanitizeGuestStackTrace(
	rawStack: string,
	getPageUrl?: () => string,
): string {
	if (!rawStack) return '';
	const pageUrl = getPageUrl?.() || 'about:blank';
	const raw = typeof rawStack === 'string' ? rawStack : String(rawStack);
	if (raw.length <= MAX_STACK_CACHE_KEY_CHARS) {
		if (pageUrl !== cachedStackPageUrl) {
			sanitizedStackCache.clear();
			cachedStackPageUrl = pageUrl;
		} else {
			const cached = sanitizedStackCache.get(raw);
			if (cached !== undefined) return cached;
		}
	}

	const limit =
		raw.length > MAX_STACK_RAW_CHARS ? MAX_STACK_RAW_CHARS : raw.length;
	let result = '';
	let hasOut = false;
	let seenFrame = false;
	let pos = 0;
	let lineCount = 0;
	while (pos <= limit && lineCount < MAX_STACK_LINES) {
		const nl = raw.indexOf('\n', pos);
		const end = nl < 0 || nl > limit ? limit : nl;
		const line =
			end - pos > MAX_STACK_LINE_CHARS
				? raw.slice(pos, pos + MAX_STACK_LINE_CHARS)
				: raw.slice(pos, end);
		lineCount++;
		const isFrame = isStackFrameLine(line);
		if (!isFrame && !seenFrame) {
			result = hasOut ? result + '\n' + line : line;
			hasOut = true;
		} else {
			seenFrame = true;
			if (!isFrame) {
				if (!INTERNAL_STACK_PATTERN.test(line)) {
					result = hasOut ? result + '\n' + line : line;
					hasOut = true;
				}
			} else {
				const unwrapped = unwrapEvalWrapper(line);
				if (!INTERNAL_STACK_PATTERN.test(unwrapped)) {
					const remapped = remapGuestLocation(unwrapped, pageUrl);
					result = hasOut ? result + '\n' + remapped : remapped;
					hasOut = true;
				}
			}
		}
		if (nl < 0 || nl >= limit) break;
		pos = nl + 1;
	}
	if (raw.length <= MAX_STACK_CACHE_KEY_CHARS) {
		if (sanitizedStackCache.size >= MAX_STACK_CACHE_ENTRIES) {
			sanitizedStackCache.clear();
		}
		sanitizedStackCache.set(raw, result);
	}
	return result;
}

/** @internal */
export function formatGuestCallSites(
	err: unknown,
	sites: readonly CallSiteLike[],
	getPageUrl?: () => string,
): string {
	const name =
		err && typeof (err as { name?: unknown }).name === 'string'
			? (err as { name: string }).name
			: 'Error';
	const message =
		err && typeof (err as { message?: unknown }).message === 'string'
			? (err as { message: string }).message
			: '';
	let out = message ? `${name}: ${message}` : name;
	for (let i = 0; i < sites.length; i++) {
		out += `\n    at ${sites[i].toString()}`;
	}
	return sanitizeGuestStackTrace(out, getPageUrl);
}

const HAS_V8_CAPTURE_STACK_TRACE =
	typeof (Error as unknown as { captureStackTrace?: unknown })
		.captureStackTrace === 'function';

let activeStackSanitizerDepth = 0;
let activeStackPageUrlProvider: (() => string) | undefined;
let prevHostPrepareStackDesc: PropertyDescriptor | undefined;
let prevHostPrepareStackFn:
	((err: Error, sites: CallSiteLike[]) => unknown) | undefined;
let hostPrepareStackInstalled = false;
let hostPrepareStackSimple = false;

const sharedScopedPrepareStackTrace = (
	err: Error,
	sites: CallSiteLike[],
): string => formatGuestCallSites(err, sites, activeStackPageUrlProvider);

function sanitizeErrorStackInPlace(
	err: Error,
	getPageUrl?: () => string,
): void {
	try {
		const sanitized = sanitizeGuestStackTrace(
			String(err.stack ?? ''),
			getPageUrl,
		);
		Object.defineProperty(err, 'stack', {
			value: sanitized,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	} catch {
		// Ignore non-configurable stack properties.
	}
}

function enterScopedStackSanitizer(
	getPageUrl?: () => string,
): (() => string) | undefined {
	const ErrorObj = Error as unknown as {
		prepareStackTrace?: (err: Error, sites: CallSiteLike[]) => unknown;
	};
	const prevProvider = activeStackPageUrlProvider;
	activeStackPageUrlProvider = getPageUrl;
	if (activeStackSanitizerDepth === 0) {
		if (
			hostPrepareStackSimple &&
			ErrorObj.prepareStackTrace === prevHostPrepareStackFn
		) {
			ErrorObj.prepareStackTrace = sharedScopedPrepareStackTrace;
			hostPrepareStackInstalled = true;
		} else {
			hostPrepareStackSimple = false;
			prevHostPrepareStackFn = undefined;
			prevHostPrepareStackDesc = Object.getOwnPropertyDescriptor(
				ErrorObj,
				'prepareStackTrace',
			);
			hostPrepareStackInstalled = false;
			if (!prevHostPrepareStackDesc) {
				try {
					Object.defineProperty(ErrorObj, 'prepareStackTrace', {
						value: sharedScopedPrepareStackTrace,
						writable: true,
						enumerable: false,
						configurable: true,
					});
					hostPrepareStackInstalled = true;
					hostPrepareStackSimple = true;
				} catch {
					// Host Error.prepareStackTrace is non-configurable; fall back gracefully.
				}
			} else if (
				prevHostPrepareStackDesc.writable &&
				!prevHostPrepareStackDesc.get &&
				!prevHostPrepareStackDesc.set &&
				!prevHostPrepareStackDesc.enumerable
			) {
				prevHostPrepareStackFn = prevHostPrepareStackDesc.value as
					((err: Error, sites: CallSiteLike[]) => unknown) | undefined;
				ErrorObj.prepareStackTrace = sharedScopedPrepareStackTrace;
				hostPrepareStackInstalled = true;
				hostPrepareStackSimple = true;
			} else {
				try {
					Object.defineProperty(ErrorObj, 'prepareStackTrace', {
						value: sharedScopedPrepareStackTrace,
						writable: true,
						enumerable: false,
						configurable: true,
					});
					hostPrepareStackInstalled = true;
				} catch {
					// Host Error.prepareStackTrace is non-configurable; fall back gracefully.
				}
			}
		}
	}
	activeStackSanitizerDepth++;
	return prevProvider;
}

function exitScopedStackSanitizer(
	prevProvider: (() => string) | undefined,
): void {
	const ErrorObj = Error as unknown as {
		prepareStackTrace?: (err: Error, sites: CallSiteLike[]) => unknown;
	};
	activeStackSanitizerDepth--;
	activeStackPageUrlProvider = prevProvider;
	if (activeStackSanitizerDepth === 0) {
		if (hostPrepareStackSimple) {
			if (
				hostPrepareStackInstalled &&
				ErrorObj.prepareStackTrace === sharedScopedPrepareStackTrace
			) {
				ErrorObj.prepareStackTrace = prevHostPrepareStackFn;
			} else {
				hostPrepareStackSimple = false;
				prevHostPrepareStackFn = undefined;
			}
			hostPrepareStackInstalled = false;
			return;
		}
		if (
			hostPrepareStackInstalled &&
			ErrorObj.prepareStackTrace === sharedScopedPrepareStackTrace
		) {
			if (prevHostPrepareStackDesc) {
				Object.defineProperty(
					ErrorObj,
					'prepareStackTrace',
					prevHostPrepareStackDesc,
				);
			} else {
				delete ErrorObj.prepareStackTrace;
			}
		}
		hostPrepareStackInstalled = false;
		prevHostPrepareStackDesc = undefined;
	}
}

/** @internal */
export function withScopedStackSanitizer<T>(
	fn: () => T,
	getPageUrl?: () => string,
): T {
	// Fast path for non-V8 runtimes (e.g. js2wasm) where Error.prepareStackTrace
	// is never invoked by the engine: avoid per-call Object.defineProperty and
	// closure allocations on the bump heap, sanitizing only if fn() throws.
	if (!HAS_V8_CAPTURE_STACK_TRACE) {
		try {
			return fn();
		} catch (err) {
			if (err instanceof Error) {
				sanitizeErrorStackInPlace(err, getPageUrl);
			}
			throw err;
		}
	}

	const prevProvider = enterScopedStackSanitizer(getPageUrl);
	let thrownValue: unknown;
	let didThrow = false;
	try {
		return fn();
	} catch (err) {
		didThrow = true;
		thrownValue = err;
	} finally {
		if (didThrow && thrownValue instanceof Error) {
			sanitizeErrorStackInPlace(thrownValue, getPageUrl);
		}
		exitScopedStackSanitizer(prevProvider);
	}
	throw thrownValue;
}

const TRUSTED_VIRTUAL_EVENTS = new WeakSet<VirtualEvent>();
let lastEventTimeStamp = 0;

function nextEventTimeStamp(): number {
	const raw =
		typeof performance !== 'undefined' && typeof performance.now === 'function'
			? performance.now()
			: Date.now();
	if (raw > lastEventTimeStamp) {
		lastEventTimeStamp = raw;
		return raw;
	}
	lastEventTimeStamp += 0.001;
	return lastEventTimeStamp;
}

/** @internal Marks a VirtualEvent instance as browser/host-trusted (`isTrusted: true`). */
export function markVirtualEventTrusted<T extends VirtualEvent>(event: T): T {
	TRUSTED_VIRTUAL_EVENTS.add(event);
	return event;
}

type EventFieldName = 'target' | 'currentTarget' | 'eventPhase';

// Writes target/currentTarget/eventPhase safely even when a guest script or a
// native Event prototype defines one of them as a getter-only accessor.
function assignEventField(
	event: VirtualEvent,
	prop: EventFieldName,
	value: VirtualEventTarget | number | null,
): void {
	if (event instanceof VirtualEvent) {
		if (prop === 'target') {
			event._target = value as VirtualEventTarget | null;
			try {
				event.target = value as VirtualEventTarget | null;
				return;
			} catch {
				// Fall through to descriptor handling for non-writable overrides.
			}
		} else if (prop === 'currentTarget') {
			event._currentTarget = value as VirtualEventTarget | null;
			try {
				event.currentTarget = value as VirtualEventTarget | null;
				return;
			} catch {
				// Fall through to descriptor handling for non-writable overrides.
			}
		} else {
			event._eventPhase = value as number;
			try {
				event.eventPhase = value as number;
				return;
			} catch {
				// Fall through to descriptor handling for non-writable overrides.
			}
		}
	}
	try {
		const ownDesc = Object.getOwnPropertyDescriptor(event, prop);
		if (ownDesc) {
			if (ownDesc.writable) {
				(event as unknown as Record<string, unknown>)[prop] = value;
				return;
			}
			if (ownDesc.set) {
				ownDesc.set.call(event, value);
				return;
			}
			if (ownDesc.configurable) {
				Object.defineProperty(event, prop, {
					value,
					writable: true,
					enumerable: ownDesc.enumerable ?? true,
					configurable: true,
				});
			}
			return;
		}
		let proto: object | null = Object.getPrototypeOf(event);
		while (proto) {
			const protoDesc = Object.getOwnPropertyDescriptor(proto, prop);
			if (protoDesc) {
				if (protoDesc.set) {
					protoDesc.set.call(event, value);
					return;
				}
				if (!protoDesc.writable) {
					Object.defineProperty(event, prop, {
						value,
						writable: true,
						enumerable: protoDesc.enumerable ?? true,
						configurable: true,
					});
					return;
				}
				break;
			}
			proto = Object.getPrototypeOf(proto);
		}
		(event as unknown as Record<string, unknown>)[prop] = value;
	} catch {
		// Ignore non-configurable getter-only overrides installed by guest code.
	}
}

function reportListenerError(eventType: string, err: unknown): void {
	if (eventType !== 'error' && typeof globalThis.reportError === 'function') {
		try {
			globalThis.reportError(err);
			return;
		} catch {
			// Fall back to console.error.
		}
	}
	if (typeof console !== 'undefined' && typeof console.error === 'function') {
		console.error(err);
	}
}

function getIsTrusted(this: VirtualEvent): boolean {
	return TRUSTED_VIRTUAL_EVENTS.has(this);
}

const IS_TRUSTED_DESC: PropertyDescriptor = Object.freeze({
	get: getIsTrusted,
	enumerable: true,
	configurable: false,
});

const EMPTY_EVENT_PATH: VirtualEventTarget[] = [];

export class VirtualEvent {
	type: string;
	bubbles: boolean;
	cancelable: boolean;
	readonly composed: boolean;
	readonly timeStamp: number;
	declare readonly isTrusted: boolean;

	target: VirtualEventTarget | null = null;
	currentTarget: VirtualEventTarget | null = null;
	eventPhase: number = EVENT_PHASE.NONE;
	defaultPrevented = false;

	/** @internal */
	_target: VirtualEventTarget | null = null;
	/** @internal */
	_currentTarget: VirtualEventTarget | null = null;
	/** @internal */
	_eventPhase: number = EVENT_PHASE.NONE;
	/** @internal */
	_propagationStopped = false;
	/** @internal */
	_immediatePropagationStopped = false;
	/** @internal */
	_inPassiveListener = false;
	/** @internal */
	_path: VirtualEventTarget[] = EMPTY_EVENT_PATH;
	/** @internal */
	_currentTargetRaw: VirtualEventTarget | null = null;
	/** @internal */
	_dispatchedOnWindow = false;

	constructor(type: string, init: VirtualEventInit | null = {}) {
		const opts = init ?? {};
		this.type = typeof type === 'string' ? type : String(type);
		this.bubbles = Boolean(opts.bubbles);
		this.cancelable = Boolean(opts.cancelable);
		this.composed = Boolean(opts.composed);
		this.timeStamp = nextEventTimeStamp();
		Object.defineProperty(this, 'isTrusted', IS_TRUSTED_DESC);
	}

	get cancelBubble(): boolean {
		return this._propagationStopped;
	}

	set cancelBubble(value: boolean) {
		if (value) this._propagationStopped = true;
	}

	stopPropagation(): void {
		this._propagationStopped = true;
	}

	stopImmediatePropagation(): void {
		this._propagationStopped = true;
		this._immediatePropagationStopped = true;
	}

	preventDefault(): void {
		if (this.cancelable && !this._inPassiveListener) {
			this.defaultPrevented = true;
		}
	}

	initEvent(type: string, bubbles = false, cancelable = false): void {
		if (this._eventPhase !== EVENT_PHASE.NONE) return;
		this._propagationStopped = false;
		this._immediatePropagationStopped = false;
		this.defaultPrevented = false;
		assignEventField(this, 'target', null);
		this.type = String(type);
		this.bubbles = Boolean(bubbles);
		this.cancelable = Boolean(cancelable);
		TRUSTED_VIRTUAL_EVENTS.delete(this);
	}

	composedPath(): VirtualEventTarget[] {
		if (this._path.length === 0) return [];
		const current = this._currentTargetRaw;
		if (!current) {
			return this._path.slice();
		}
		return filterComposedPathForTarget(this._path, current);
	}
}

export class VirtualCustomEvent<T = unknown> extends VirtualEvent {
	readonly detail: T;

	constructor(type: string, init: VirtualCustomEventInit<T> | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.detail = (opts.detail ?? null) as T;
	}
}

export interface VirtualToggleEventInit extends VirtualEventInit {
	oldState?: string;
	newState?: string;
}

export class VirtualToggleEvent extends VirtualEvent {
	readonly oldState: string;
	readonly newState: string;

	constructor(type: string, init: VirtualToggleEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const rawOldState = opts.oldState;
		const rawNewState = opts.newState;
		this.oldState = rawOldState !== undefined ? String(rawOldState) : 'closed';
		this.newState = rawNewState !== undefined ? String(rawNewState) : 'closed';
	}
}

export type VirtualEventListener =
	((event: VirtualEvent) => void) | { handleEvent(event: VirtualEvent): void };

export interface AddEventListenerOptionsLike {
	capture?: boolean;
	once?: boolean;
	passive?: boolean;
	signal?: AbortSignal | null;
}

interface ListenerEntry {
	listener: VirtualEventListener;
	capture: boolean;
	once: boolean;
	passive: boolean;
	removed?: boolean;
	handlerKey?: string;
}

function getContainingShadowRoot(
	node: VirtualEventTarget,
): VirtualShadowRoot | null {
	let cur: VirtualNode | null = node instanceof VirtualNode ? node : null;
	while (cur) {
		if (cur instanceof VirtualShadowRoot) return cur;
		cur = cur.parentNode;
	}
	return null;
}

function isShadowRootAncestorOf(
	sr: VirtualShadowRoot,
	node: VirtualEventTarget,
): boolean {
	let cur = getContainingShadowRoot(node);
	while (cur) {
		if (cur === sr) return true;
		cur = getContainingShadowRoot(cur.host);
	}
	return false;
}

function filterComposedPathForTarget(
	fullPath: VirtualEventTarget[],
	current: VirtualEventTarget,
): VirtualEventTarget[] {
	const out: VirtualEventTarget[] = [];
	for (let i = 0; i < fullPath.length; i++) {
		const entry = fullPath[i];
		const sr = getContainingShadowRoot(entry);
		if (sr && sr.mode === 'closed' && !isShadowRootAncestorOf(sr, current)) {
			continue;
		}
		out.push(entry);
	}
	return out;
}

function retargetForCurrentTarget(
	originalTarget: VirtualEventTarget,
	current: VirtualEventTarget,
): VirtualEventTarget {
	let retargeted = originalTarget;
	while (true) {
		const sr = getContainingShadowRoot(retargeted);
		if (!sr) {
			if (
				retargeted instanceof VirtualDocument &&
				retargeted._exposedDocument
			) {
				return retargeted._exposedDocument as VirtualEventTarget;
			}
			return retargeted;
		}
		if (isShadowRootAncestorOf(sr, current)) return retargeted;
		retargeted = sr.host;
	}
}

const EVENT_TARGET_ALIASES = new WeakMap<object, VirtualEventTarget>();
const EVENT_LISTENERS_MAP = new WeakMap<
	VirtualEventTarget,
	Map<string, ListenerEntry[]>
>();
const LISTENER_DEDUP_INDEX = new WeakMap<
	ListenerEntry[],
	{ cap: Set<VirtualEventListener>; bub: Set<VirtualEventListener> }
>();

function normalizeEventKey(type: string): string {
	if (typeof type === 'string') {
		if (
			type === 'click' ||
			type === 'input' ||
			type === 'change' ||
			type === 'keydown' ||
			type === 'keyup' ||
			type === 'mousemove' ||
			type === 'scroll' ||
			type === 'load'
		) {
			return type;
		}
		return type.toLowerCase();
	}
	return String(type).toLowerCase();
}

function resolveEventTarget(raw: unknown): VirtualEventTarget | null {
	if (
		raw instanceof VirtualEventTarget &&
		(raw as unknown as { _hasOwnListenerSlot?: boolean })._hasOwnListenerSlot
	) {
		return raw;
	}
	if (raw && typeof raw === 'object') {
		const aliased = EVENT_TARGET_ALIASES.get(raw);
		if (aliased) return aliased;
		const doc = (raw as { doc?: unknown }).doc;
		if (doc instanceof VirtualDocument && doc._windowEventTarget) {
			return doc._windowEventTarget;
		}
	}
	return null;
}

function fastInlineCssProp(prop: string): string {
	switch (prop) {
		case 'display':
		case 'position':
		case 'top':
		case 'left':
		case 'right':
		case 'bottom':
		case 'width':
		case 'height':
		case 'min-width':
		case 'max-width':
		case 'min-height':
		case 'max-height':
		case 'margin':
		case 'margin-top':
		case 'margin-right':
		case 'margin-bottom':
		case 'margin-left':
		case 'padding':
		case 'padding-top':
		case 'padding-right':
		case 'padding-bottom':
		case 'padding-left':
		case 'color':
		case 'background':
		case 'background-color':
		case 'border':
		case 'border-radius':
		case 'font':
		case 'font-size':
		case 'font-weight':
		case 'font-family':
		case 'line-height':
		case 'text-align':
		case 'opacity':
		case 'visibility':
		case 'overflow':
		case 'overflow-x':
		case 'overflow-y':
		case 'z-index':
		case 'flex':
		case 'flex-direction':
		case 'align-items':
		case 'justify-content':
		case 'gap':
		case 'transform':
		case 'transition':
		case 'cursor':
		case 'pointer-events':
		case 'box-sizing':
			return prop;
		default:
			return prop.toLowerCase();
	}
}

function fastEventKey(type: string): string {
	switch (type) {
		case 'click':
		case 'input':
		case 'change':
		case 'submit':
		case 'focus':
		case 'blur':
		case 'keydown':
		case 'keyup':
		case 'keypress':
		case 'mousedown':
		case 'mouseup':
		case 'mousemove':
		case 'mouseenter':
		case 'mouseleave':
		case 'mouseover':
		case 'mouseout':
		case 'pointerdown':
		case 'pointerup':
		case 'pointermove':
		case 'touchstart':
		case 'touchmove':
		case 'touchend':
		case 'scroll':
		case 'resize':
		case 'load':
		case 'error':
		case 'message':
		case 'wheel':
		case 'contextmenu':
		case 'dblclick':
		case 'play':
		case 'pause':
		case 'ended':
		case 'timeupdate':
		case 'canplay':
		case 'abort':
		case 'open':
		case 'close':
		case 'popstate':
		case 'hashchange':
		case 'beforeunload':
		case 'unload':
		case 'visibilitychange':
			return type;
		default:
			return type.toLowerCase();
	}
}

export class VirtualEventTarget {
	/** @internal */
	readonly _hasOwnListenerSlot = true;
	/** @internal */
	_stackUrlProvider: (() => string) | null = null;
	/** @internal */
	_currentTargetOverride: VirtualEventTarget | null = null;

	/** @internal */
	static _bindTargetAlias(alias: object, target: VirtualEventTarget): void {
		EVENT_TARGET_ALIASES.set(alias, target);
	}

	/** @internal */
	static _unbindTargetAlias(alias: object): void {
		EVENT_TARGET_ALIASES.delete(alias);
	}

	/** @internal */
	_setStackUrlProvider(provider: (() => string) | null): void {
		this._stackUrlProvider = provider;
	}

	/** @internal */
	_setCurrentTargetOverride(target: VirtualEventTarget | null): void {
		this._currentTargetOverride = target;
	}

	private resolveStackUrl(): string {
		if (this._stackUrlProvider) {
			return this._stackUrlProvider();
		}
		if (this instanceof VirtualDocument) {
			return this.url;
		}
		if (this instanceof VirtualNode && this._ownerDocument) {
			return (
				this._ownerDocument._stackUrlProvider?.() ?? this._ownerDocument.url
			);
		}
		return 'about:blank';
	}

	addEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?: boolean | AddEventListenerOptionsLike,
	): void {
		const self = resolveEventTarget(this);
		if (!self || !listener) return;
		const signal = typeof options === 'object' ? options?.signal : null;
		if (signal?.aborted) return;
		const capture =
			typeof options === 'boolean' ? options : Boolean(options?.capture);
		const once = typeof options === 'object' && Boolean(options?.once);
		const passive = typeof options === 'object' && Boolean(options?.passive);

		let listenersMap = EVENT_LISTENERS_MAP.get(self);
		if (!listenersMap) {
			listenersMap = new Map();
			EVENT_LISTENERS_MAP.set(self, listenersMap);
		}
		self._hasAnyListeners = true;
		let list = listenersMap.get(type);
		if (!list) {
			list = [];
			listenersMap.set(type, list);
		}
		const dedup = LISTENER_DEDUP_INDEX.get(list);
		if (dedup) {
			const bucket = capture ? dedup.cap : dedup.bub;
			if (bucket.has(listener)) return;
			bucket.add(listener);
		} else {
			for (let i = 0; i < list.length; i++) {
				if (list[i].listener === listener && list[i].capture === capture) {
					return;
				}
			}
			if (list.length >= 16) {
				const cap = new Set<VirtualEventListener>();
				const bub = new Set<VirtualEventListener>();
				for (let i = 0; i < list.length; i++) {
					if (list[i].capture) cap.add(list[i].listener);
					else bub.add(list[i].listener);
				}
				if (capture) cap.add(listener);
				else bub.add(listener);
				LISTENER_DEDUP_INDEX.set(list, { cap, bub });
			}
		}
		list.push({ listener, capture, once, passive });
		if (signal && typeof signal.addEventListener === 'function') {
			signal.addEventListener(
				'abort',
				() => {
					self.removeEventListener(type, listener, { capture });
				},
				{ once: true },
			);
		}
	}

	removeEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?: boolean | { capture?: boolean },
	): void {
		const self = resolveEventTarget(this);
		const listenersMap = self ? EVENT_LISTENERS_MAP.get(self) : undefined;
		if (!self || !listener || !listenersMap) return;
		const list = listenersMap.get(type);
		if (!list) return;
		const capture =
			typeof options === 'boolean' ? options : Boolean(options?.capture);
		const dedup = LISTENER_DEDUP_INDEX.get(list);
		if (dedup && !(capture ? dedup.cap : dedup.bub).has(listener)) return;
		for (let i = 0; i < list.length; i++) {
			if (list[i].listener === listener && list[i].capture === capture) {
				list[i].removed = true;
				list.splice(i, 1);
				if (dedup) {
					(capture ? dedup.cap : dedup.bub).delete(listener);
				}
				if (list.length === 0) {
					LISTENER_DEDUP_INDEX.delete(list);
					listenersMap.delete(type);
					if (listenersMap.size === 0) {
						self._hasAnyListeners = false;
					}
				}
				return;
			}
		}
	}

	/** @internal */
	_eventHandlers: Map<
		string,
		((event: VirtualEvent) => unknown) | null
	> | null = null;
	/** @internal */
	_hasAnyListeners = false;

	/** @internal */
	_getEventListeners(): Array<{
		type: string;
		listener: VirtualEventListener;
		capture: boolean;
		once: boolean;
		passive: boolean;
	}> {
		const self = resolveEventTarget(this);
		const out: Array<{
			type: string;
			listener: VirtualEventListener;
			capture: boolean;
			once: boolean;
			passive: boolean;
		}> = [];
		const listenersMap = self ? EVENT_LISTENERS_MAP.get(self) : undefined;
		if (listenersMap) {
			for (const [type, list] of listenersMap.entries()) {
				for (const entry of list) {
					out.push({
						type,
						listener: entry.listener,
						capture: entry.capture,
						once: entry.once,
						passive: entry.passive,
					});
				}
			}
		}
		return out;
	}

	/** @internal */
	_clearListeners(): void {
		const listenersMap = EVENT_LISTENERS_MAP.get(this);
		if (listenersMap) {
			listenersMap.clear();
			EVENT_LISTENERS_MAP.delete(this);
		}
		this._eventHandlers?.clear();
		this._eventHandlers = null;
		this._hasAnyListeners = false;
	}

	/** @internal */
	_setEventHandler(type: string, handler: unknown): void {
		const self = resolveEventTarget(this);
		if (!self) return;
		const key = normalizeEventKey(type);
		if (!self._eventHandlers) self._eventHandlers = new Map();
		const fn =
			typeof handler === 'function'
				? (handler as (event: VirtualEvent) => unknown)
				: null;
		self._eventHandlers.set(key, fn);
		let byType = EVENT_LISTENERS_MAP.get(self);
		let list = byType?.get(key);
		if (fn === null) {
			if (list) {
				let write = 0;
				for (let i = 0; i < list.length; i++) {
					const entry = list[i];
					if (entry.handlerKey === key) {
						entry.removed = true;
					} else {
						if (write !== i) list[write] = entry;
						write++;
					}
				}
				if (write !== list.length) list.length = write;
				if (list.length === 0 && byType) {
					LISTENER_DEDUP_INDEX.delete(list);
					byType.delete(key);
					if (byType.size === 0) {
						self._hasAnyListeners = false;
					}
				}
			}
			return;
		}
		if (!byType) {
			byType = new Map();
			EVENT_LISTENERS_MAP.set(self, byType);
		}
		self._hasAnyListeners = true;
		if (!list) {
			list = [];
			byType.set(key, list);
		}
		for (let i = 0; i < list.length; i++) {
			if (list[i].handlerKey === key) {
				list[i].listener = fn;
				return;
			}
		}
		list.push({
			listener: fn,
			capture: false,
			once: false,
			passive: false,
			handlerKey: key,
		});
	}

	/** @internal */
	_getEventHandler(type: string): ((event: VirtualEvent) => unknown) | null {
		const self = resolveEventTarget(this);
		if (!self) return null;
		const handlers = self._eventHandlers;
		const canHaveInlineAttr = self instanceof VirtualElement && self._hasOnAttr;
		if (!handlers && !canHaveInlineAttr) return null;
		const key = normalizeEventKey(type);
		if (handlers) {
			const existing = handlers.get(key);
			if (existing !== undefined) {
				return existing;
			}
		}
		if (canHaveInlineAttr) {
			const raw = self._getAttributeInternal(`on${key}`);
			if (raw !== null) {
				const compiled = compileInlineEventHandler(self, raw);
				if (!self._eventHandlers) self._eventHandlers = new Map();
				self._eventHandlers.set(key, compiled);
				return compiled;
			}
		}
		return null;
	}

	/** @internal */
	_hasListenersFor(type: string, phase: number): boolean {
		if (this._hasAnyListeners) {
			const list = EVENT_LISTENERS_MAP.get(this)?.get(type);
			if (list && list.length > 0) return true;
		}
		if (phase === EVENT_PHASE.CAPTURING_PHASE) return false;
		const handlers = this._eventHandlers;
		const canHaveInlineAttr = this instanceof VirtualElement && this._hasOnAttr;
		if (!handlers && !canHaveInlineAttr) return false;
		const key = fastEventKey(type);
		if (handlers?.get(key)) return true;
		if (canHaveInlineAttr && this.hasAttribute(`on${key}`)) {
			return true;
		}
		return false;
	}

	/** @internal */
	_invokeListeners(event: VirtualEvent, phase: number): void {
		const list = EVENT_LISTENERS_MAP.get(this)?.get(event.type);
		const eventKey = fastEventKey(event.type);
		let hasHandlerSlot = false;
		if (list && phase !== EVENT_PHASE.CAPTURING_PHASE) {
			for (let i = 0; i < list.length; i++) {
				if (list[i].handlerKey === eventKey) {
					hasHandlerSlot = true;
					break;
				}
			}
		}
		const inlineHandler =
			!hasHandlerSlot && phase !== EVENT_PHASE.CAPTURING_PHASE
				? this._getEventHandler(event.type)
				: null;
		if ((!list || list.length === 0) && !inlineHandler) return;

		const listLen = list ? list.length : 0;
		const single = listLen === 1 ? list![0] : undefined;
		const snapshot = listLen > 1 ? list!.slice() : undefined;
		const currentTarget = this._currentTargetOverride ?? this;
		event._currentTargetRaw = this;
		assignEventField(event, 'currentTarget', currentTarget);
		assignEventField(event, 'eventPhase', phase);
		const getPageUrl = HAS_V8_CAPTURE_STACK_TRACE
			? () => this.resolveStackUrl()
			: undefined;
		const prevProvider = HAS_V8_CAPTURE_STACK_TRACE
			? enterScopedStackSanitizer(getPageUrl)
			: undefined;

		try {
			for (let i = 0; i < listLen; i++) {
				if (event._immediatePropagationStopped) break;
				const entry = snapshot ? snapshot[i] : single!;
				if (entry.removed) continue;
				if (phase === EVENT_PHASE.CAPTURING_PHASE && !entry.capture) continue;
				if (phase === EVENT_PHASE.BUBBLING_PHASE && entry.capture) continue;

				if (entry.once) {
					this.removeEventListener(event.type, entry.listener, entry.capture);
				}
				const prevPassive = event._inPassiveListener;
				if (entry.passive) event._inPassiveListener = true;
				const isHandlerSlot = entry.handlerKey !== undefined;
				try {
					if (typeof entry.listener === 'function') {
						const result: unknown = entry.listener.call(currentTarget, event);
						if (isHandlerSlot && result === false && event.type !== 'error') {
							event.preventDefault();
						}
					} else {
						entry.listener.handleEvent(event);
					}
				} catch (err) {
					if (err instanceof Error) {
						sanitizeErrorStackInPlace(err, getPageUrl);
					}
					reportListenerError(event.type, err);
				} finally {
					event._inPassiveListener = prevPassive;
				}
			}

			if (inlineHandler && !event._immediatePropagationStopped) {
				try {
					const result = inlineHandler.call(currentTarget, event);
					if (result === false && event.type !== 'error') {
						event.preventDefault();
					}
				} catch (err) {
					if (err instanceof Error) {
						sanitizeErrorStackInPlace(err, getPageUrl);
					}
					reportListenerError(event.type, err);
				}
			}
		} finally {
			if (HAS_V8_CAPTURE_STACK_TRACE) {
				exitScopedStackSanitizer(prevProvider);
			}
		}
	}

	dispatchEvent(event: VirtualEvent): boolean {
		const self = resolveEventTarget(this);
		if (!self) return true;
		if (!event || typeof event !== 'object') {
			throw new TypeError(
				"Failed to execute 'dispatchEvent' on 'EventTarget': parameter 1 is not of type 'Event'.",
			);
		}
		// Per W3C DOM spec §2.9, re-dispatching an event that is already being
		// dispatched throws InvalidStateError (prevents infinite recursion).
		const currentPhase = event.eventPhase;
		if (currentPhase !== undefined && currentPhase !== EVENT_PHASE.NONE) {
			throw new DOMException(
				"Failed to execute 'dispatchEvent' on 'EventTarget': The event is already being dispatched.",
				'InvalidStateError',
			);
		}
		if (
			event.type === 'pointerlockchange' ||
			event.type === 'fullscreenchange'
		) {
			const owningDoc =
				self instanceof VirtualDocument
					? self
					: self instanceof VirtualNode
						? self._ownerDocument
						: null;
			const detail = (event as { detail?: unknown }).detail as
				| {
						pointerLockNodeId?: number | null;
						fullscreenNodeId?: number | null;
				  }
				| undefined;
			if (owningDoc && detail && typeof detail === 'object') {
				if (
					event.type === 'pointerlockchange' &&
					'pointerLockNodeId' in detail
				) {
					const lockId = detail.pointerLockNodeId;
					const lockNode =
						typeof lockId === 'number' && lockId > 0
							? owningDoc.getNodeById(lockId)
							: null;
					owningDoc._pointerLockElement =
						lockNode instanceof VirtualElement ? lockNode : null;
				}
				if (event.type === 'fullscreenchange' && 'fullscreenNodeId' in detail) {
					const fsId = detail.fullscreenNodeId;
					const fsNode =
						typeof fsId === 'number' && fsId > 0
							? owningDoc.getNodeById(fsId)
							: null;
					owningDoc._fullscreenElement =
						fsNode instanceof VirtualElement ? fsNode : null;
				}
			}
		}
		if (
			event.type === 'DOMContentLoaded' &&
			event._dispatchedOnWindow &&
			self._currentTargetOverride !== null
		) {
			// vdomWorker dispatches DOMContentLoaded to document (which already
			// bubbles to window) and then invokes window.dispatchEvent(dclEvent).
			event._dispatchedOnWindow = false;
			return !event.defaultPrevented;
		}
		const eventType = event.type;
		const eventKey = fastEventKey(eventType);
		const selfIsNode = self instanceof VirtualNode;
		const composed = event.composed;

		let hasListeners = false;
		let onAttrName: string | null = null;
		let cur: VirtualEventTarget | null = self;
		let tail: VirtualEventTarget = self;

		const nextParentOf = (node: VirtualNode): VirtualNode | null => {
			if (
				node.nodeType === NODE_TYPE.DOCUMENT_FRAGMENT_NODE &&
				node instanceof VirtualShadowRoot
			) {
				if (!composed && isShadowRootAncestorOf(node, self as VirtualNode)) {
					return null;
				}
				return node.host;
			}
			const parent = node._parentNode;
			if (
				parent !== null &&
				parent.nodeType === NODE_TYPE.ELEMENT_NODE &&
				(parent as VirtualElement)._vdomShadowRoot !== null
			) {
				const slot = findAssignedSlotForSlottable(
					(parent as VirtualElement)._vdomShadowRoot!,
					node,
				);
				return slot ?? parent;
			}
			return parent;
		};

		while (cur !== null) {
			tail = cur;
			if (!hasListeners) {
				if (cur._hasAnyListeners) {
					const list = EVENT_LISTENERS_MAP.get(cur)?.get(eventType);
					if (list && list.length > 0) hasListeners = true;
				}
				if (!hasListeners && cur._eventHandlers !== null) {
					if (cur._eventHandlers.get(eventKey)) {
						hasListeners = true;
					}
				}
				if (
					!hasListeners &&
					(cur as VirtualNode).nodeType === NODE_TYPE.ELEMENT_NODE
				) {
					const rawAttrs = (
						cur as unknown as { attrs: Map<string, string> | null }
					).attrs;
					if (rawAttrs !== null && rawAttrs.size > 0) {
						if (onAttrName === null) onAttrName = `on${eventKey}`;
						if (rawAttrs.has(onAttrName)) {
							hasListeners = Boolean(cur._getEventHandler(eventType));
						}
					}
				}
			}

			if (!selfIsNode) break;
			cur = nextParentOf(cur as VirtualNode);
		}

		const tailDoc = tail instanceof VirtualDocument ? tail : null;
		const tailIsWindowDoc =
			tailDoc !== null &&
			tailDoc._windowEventTarget !== null &&
			eventType !== 'load';
		if (tailIsWindowDoc) {
			const winTarget = tailDoc._windowEventTarget!;
			if (!hasListeners) {
				if (winTarget._hasAnyListeners) {
					const list = EVENT_LISTENERS_MAP.get(winTarget)?.get(eventType);
					if (list && list.length > 0) hasListeners = true;
				}
				if (!hasListeners && winTarget._eventHandlers !== null) {
					if (winTarget._eventHandlers.get(eventKey)) {
						hasListeners = true;
					}
				}
			}
			if (eventType === 'DOMContentLoaded') {
				event._dispatchedOnWindow = true;
			}
		}

		// Fast path when no node on the dispatch path has a listener or inline
		// handler for this event type: skip dispatchPath/exposedPath allocation,
		// target retargeting, and capture/bubble loops.
		if (!hasListeners) {
			if (eventType === 'pointerdown' && selfIsNode) {
				const downDoc =
					self instanceof VirtualDocument ? self : self._ownerDocument;
				if (downDoc) {
					const stack = docAutoPopoverStacks.get(downDoc);
					docPointerDownPopovers.set(
						downDoc,
						!stack || stack.length === 0
							? EMPTY_POPOVER_SET
							: stack.length <= 8
								? stack.slice()
								: new Set(stack),
					);
				}
			}
			if (!event.defaultPrevented && selfIsNode) {
				self._onDefaultEventAction(event);
			}
			return !event.defaultPrevented;
		}

		const dispatchPath: VirtualEventTarget[] = [self];
		if (selfIsNode) {
			let p = nextParentOf(self as VirtualNode);
			while (p !== null) {
				dispatchPath.push(p);
				p = nextParentOf(p);
			}
		}
		if (tailIsWindowDoc) {
			dispatchPath.push((tail as VirtualDocument)._windowEventTarget!);
		}

		let exposedPath: VirtualEventTarget[] = dispatchPath;
		for (let i = 0; i < dispatchPath.length; i++) {
			const n = dispatchPath[i];
			if (n instanceof VirtualDocument && n._exposedDocument) {
				if (exposedPath === dispatchPath) exposedPath = dispatchPath.slice();
				exposedPath[i] = n._exposedDocument as VirtualEventTarget;
			}
		}
		if (tailIsWindowDoc) {
			if (exposedPath === dispatchPath) exposedPath = dispatchPath.slice();
			exposedPath[exposedPath.length - 1] =
				(tailDoc._windowObject as VirtualEventTarget | null) ??
				tailDoc._windowEventTarget!;
		}

		assignEventField(event, 'target', dispatchPath[0]);
		event._path = exposedPath;

		if (
			event.type === 'pointerdown' &&
			dispatchPath[0] instanceof VirtualNode
		) {
			const downDoc =
				dispatchPath[0] instanceof VirtualDocument
					? dispatchPath[0]
					: dispatchPath[0]._ownerDocument;
			if (downDoc) {
				const stack = docAutoPopoverStacks.get(downDoc);
				docPointerDownPopovers.set(
					downDoc,
					!stack || stack.length === 0
						? EMPTY_POPOVER_SET
						: stack.length <= 8
							? stack.slice()
							: new Set(stack),
				);
			}
		}

		let sanitizerEntered = false;
		let prevSanitizerProvider: (() => string) | undefined;
		try {
			// Capture phase: outermost ancestor down to immediate parent.
			for (let i = dispatchPath.length - 1; i >= 1; i--) {
				if (event._propagationStopped) break;
				const node = dispatchPath[i];
				if (!node._hasListenersFor(event.type, EVENT_PHASE.CAPTURING_PHASE)) {
					continue;
				}
				if (HAS_V8_CAPTURE_STACK_TRACE && !sanitizerEntered) {
					prevSanitizerProvider = enterScopedStackSanitizer(undefined);
					sanitizerEntered = true;
				}
				assignEventField(
					event,
					'target',
					retargetForCurrentTarget(dispatchPath[0], node),
				);
				node._invokeListeners(event, EVENT_PHASE.CAPTURING_PHASE);
			}

			// Target phase.
			if (!event._propagationStopped) {
				if (
					HAS_V8_CAPTURE_STACK_TRACE &&
					!sanitizerEntered &&
					self._hasListenersFor(event.type, EVENT_PHASE.AT_TARGET)
				) {
					prevSanitizerProvider = enterScopedStackSanitizer(undefined);
					sanitizerEntered = true;
				}
				assignEventField(event, 'target', dispatchPath[0]);
				self._invokeListeners(event, EVENT_PHASE.AT_TARGET);
			}

			// Bubble phase: immediate parent up to outermost ancestor.
			if (event.bubbles && !event._propagationStopped) {
				for (let i = 1; i < dispatchPath.length; i++) {
					if (event._propagationStopped) break;
					const node = dispatchPath[i];
					if (!node._hasListenersFor(event.type, EVENT_PHASE.BUBBLING_PHASE)) {
						continue;
					}
					if (HAS_V8_CAPTURE_STACK_TRACE && !sanitizerEntered) {
						prevSanitizerProvider = enterScopedStackSanitizer(undefined);
						sanitizerEntered = true;
					}
					assignEventField(
						event,
						'target',
						retargetForCurrentTarget(dispatchPath[0], node),
					);
					node._invokeListeners(event, EVENT_PHASE.BUBBLING_PHASE);
				}
			}
		} finally {
			if (sanitizerEntered) {
				exitScopedStackSanitizer(prevSanitizerProvider);
			}
			let finalTarget = retargetForCurrentTarget(
				dispatchPath[0],
				dispatchPath[dispatchPath.length - 1],
			);
			if (
				finalTarget instanceof VirtualDocument &&
				finalTarget._exposedDocument
			) {
				finalTarget = finalTarget._exposedDocument as VirtualEventTarget;
			}
			assignEventField(event, 'target', finalTarget);
			event._path = EMPTY_EVENT_PATH;
			event._currentTargetRaw = null;
			event._propagationStopped = false;
			event._immediatePropagationStopped = false;
			assignEventField(event, 'currentTarget', null);
			assignEventField(event, 'eventPhase', EVENT_PHASE.NONE);
		}
		if (!event.defaultPrevented && dispatchPath[0] instanceof VirtualNode) {
			dispatchPath[0]._onDefaultEventAction(event);
		}
		return !event.defaultPrevented;
	}
}

export interface VirtualMutationRecord {
	readonly type: 'childList' | 'attributes' | 'characterData';
	readonly target: VirtualNode;
	readonly addedNodes: readonly VirtualNode[];
	readonly removedNodes: readonly VirtualNode[];
	readonly previousSibling: VirtualNode | null;
	readonly nextSibling: VirtualNode | null;
	readonly attributeName: string | null;
	readonly attributeNamespace?: string | null;
	readonly oldValue: string | null;
}

export interface VirtualMutationObserverInit {
	childList?: boolean;
	attributes?: boolean;
	characterData?: boolean;
	subtree?: boolean;
	attributeOldValue?: boolean;
	characterDataOldValue?: boolean;
	attributeFilter?: string[];
}

export type VirtualMutationCallback = (
	records: VirtualMutationRecord[],
	observer: VirtualMutationObserver,
) => void;

interface ObserverRegistration {
	observer: VirtualMutationObserver;
	target: VirtualNode;
	options: VirtualMutationObserverInit;
	filterSet: Set<string> | null;
}

export class VirtualMutationObserver {
	private readonly callback: VirtualMutationCallback;
	private queue: VirtualMutationRecord[] = [];
	private scheduled = false;
	private registrations: ObserverRegistration[] = [];

	constructor(callback: VirtualMutationCallback) {
		this.callback = callback;
	}

	observe(
		target: VirtualNode,
		options: VirtualMutationObserverInit | null = {},
	): void {
		const opts = options ?? {};
		const rawAttributeFilter = opts.attributeFilter;
		const rawAttributes = opts.attributes;
		const rawCharacterData = opts.characterData;
		const attributeOldValue = Boolean(opts.attributeOldValue);
		const characterDataOldValue = Boolean(opts.characterDataOldValue);
		const attributes =
			rawAttributes !== undefined
				? Boolean(rawAttributes)
				: Boolean(attributeOldValue || rawAttributeFilter !== undefined);
		const characterData =
			rawCharacterData !== undefined
				? Boolean(rawCharacterData)
				: characterDataOldValue;
		if (
			!attributes &&
			(attributeOldValue || rawAttributeFilter !== undefined)
		) {
			throw new TypeError(
				'MutationObserver.observe: attributes cannot be false when attributeOldValue or attributeFilter is specified',
			);
		}
		if (!characterData && characterDataOldValue) {
			throw new TypeError(
				'MutationObserver.observe: characterData cannot be false when characterDataOldValue is true',
			);
		}
		let attributeFilter: string[] | undefined;
		if (rawAttributeFilter) {
			const len = rawAttributeFilter.length;
			attributeFilter = new Array<string>(len);
			for (let i = 0; i < len; i++) {
				attributeFilter[i] = rawAttributeFilter[i].toLowerCase();
			}
		}
		const normalized: VirtualMutationObserverInit = {
			childList: Boolean(opts.childList),
			attributes,
			characterData,
			subtree: Boolean(opts.subtree),
			attributeOldValue,
			characterDataOldValue,
			attributeFilter,
		};

		if (
			!normalized.childList &&
			!normalized.attributes &&
			!normalized.characterData
		) {
			throw new TypeError(
				'MutationObserver.observe requires at least one of childList, attributes, or characterData',
			);
		}

		// Replace existing registration on the same target if present.
		const existingIdx = this.registrations.findIndex(
			(r) => r.target === target,
		);
		const reg: ObserverRegistration = {
			observer: this,
			target,
			options: normalized,
			filterSet: normalized.attributeFilter
				? new Set(normalized.attributeFilter)
				: null,
		};

		if (existingIdx >= 0) {
			target._removeObserver(this.registrations[existingIdx]);
			this.registrations[existingIdx] = reg;
		} else {
			this.registrations.push(reg);
		}
		target._addObserver(reg);
	}

	disconnect(): void {
		for (const reg of this.registrations) {
			reg.target._removeObserver(reg);
		}
		this.registrations = [];
		this.queue = [];
		this.scheduled = false;
	}

	takeRecords(): VirtualMutationRecord[] {
		const out = this.queue;
		this.queue = [];
		return out;
	}

	/** @internal */
	_enqueue(record: VirtualMutationRecord): void {
		this.queue.push(record);
		if (!this.scheduled) {
			this.scheduled = true;
			queueMicrotask(() => {
				this.scheduled = false;
				if (this.queue.length === 0) return;
				const records = this.takeRecords();
				const firstTarget = records[0]?.target as
					(VirtualNode & { isDisposed?: boolean }) | undefined;
				const doc =
					firstTarget instanceof VirtualDocument
						? firstTarget
						: firstTarget?._ownerDocument;
				if (doc?.isDisposed) return;
				this.callback(records, this);
			});
		}
	}
}

export interface VirtualDOMRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

export type DocumentMutationEvent =
	| { kind: 'createElement'; nodeId: number; tagName: string }
	| { kind: 'createText'; nodeId: number; data: string }
	| { kind: 'setAttribute'; nodeId: number; name: string; value: string }
	| { kind: 'removeAttribute'; nodeId: number; name: string }
	| { kind: 'append'; parentId: number; childId: number }
	| { kind: 'insertBefore'; parentId: number; childId: number; refId: number }
	| { kind: 'remove'; parentId: number; childId: number }
	| { kind: 'setText'; nodeId: number; data: string }
	| { kind: 'setStyle'; nodeId: number; name: string; value: string }
	| { kind: 'customElementDefined'; nodeId: number };

export interface VirtualGeometryMetrics {
	x: number;
	y: number;
	width: number;
	height: number;
	top?: number;
	left?: number;
	right?: number;
	bottom?: number;
	clientWidth?: number;
	clientHeight?: number;
	scrollWidth?: number;
	scrollHeight?: number;
	offsetWidth?: number;
	offsetHeight?: number;
	offsetTop?: number;
	offsetLeft?: number;
	offsetParentNodeId?: number | null;
	scrollTop?: number;
	scrollLeft?: number;
}

export type DocumentMutationSink = (event: DocumentMutationEvent) => void;
export type GeometryReader = (nodeId: number) => VirtualGeometryMetrics | null;

export interface CustomElementLifecycleHooks {
	onConnected?(el: VirtualElement): void;
	onDisconnected?(el: VirtualElement): void;
	onAttributeChanged?(
		el: VirtualElement,
		name: string,
		oldValue: string | null,
		newValue: string | null,
	): void;
}

export interface VirtualShadowRootInit {
	mode: 'open' | 'closed';
	delegatesFocus?: boolean;
	slotAssignment?: 'named' | 'manual';
	clonable?: boolean;
	serializable?: boolean;
	/** @internal */
	_declarative?: boolean;
}

export interface VirtualGetHTMLOptions {
	serializableShadowRoots?: boolean;
	shadowRoots?: Iterable<VirtualShadowRoot>;
}

const pendingSlotChangeQueue = new Set<VirtualElement>();
let slotChangeMicrotaskScheduled = false;
let slotChangeFlushCount = 0;
const MAX_CONSECUTIVE_SLOT_CHANGE_FLUSHES = 64;

/** @internal */
export function scheduleSlotChangeEvent(slotEl: VirtualElement): void {
	pendingSlotChangeQueue.add(slotEl);
	if (slotChangeMicrotaskScheduled) return;
	if (slotChangeFlushCount >= MAX_CONSECUTIVE_SLOT_CHANGE_FLUSHES) {
		// Guard against runaway slotchange -> mutate -> slotchange microtask loops.
		pendingSlotChangeQueue.clear();
		return;
	}
	slotChangeMicrotaskScheduled = true;
	queueMicrotask(() => {
		slotChangeMicrotaskScheduled = false;
		if (pendingSlotChangeQueue.size === 0) {
			slotChangeFlushCount = 0;
			return;
		}
		slotChangeFlushCount++;
		const dispatchSlotChange = (slot: VirtualElement): void => {
			if (slot.ownerDocument?.isDisposed) return;
			try {
				slot.dispatchEvent(
					new VirtualEvent('slotchange', {
						bubbles: true,
						cancelable: false,
						composed: false,
					}),
				);
			} catch {
				// Isolate guest slotchange errors so remaining slots and the worker survive.
			}
		};
		if (pendingSlotChangeQueue.size === 1) {
			const slot = pendingSlotChangeQueue.values().next().value!;
			pendingSlotChangeQueue.clear();
			dispatchSlotChange(slot);
		} else {
			const batch = Array.from(pendingSlotChangeQueue);
			pendingSlotChangeQueue.clear();
			for (let i = 0; i < batch.length; i++) {
				dispatchSlotChange(batch[i]);
			}
		}
		if (!slotChangeMicrotaskScheduled) {
			slotChangeFlushCount = 0;
		}
	});
}

function findSlotsInShadowRoot(
	sr: VirtualShadowRoot,
	out: VirtualElement[] = [],
): VirtualElement[] {
	for (const child of sr._childNodes) {
		if (child instanceof VirtualElement) {
			if (child.localName === 'slot') out.push(child);
			findSlotsInShadowRoot(child as unknown as VirtualShadowRoot, out);
		}
	}
	return out;
}

function notifyShadowSlotsForName(
	sr: VirtualShadowRoot,
	slotName: string,
): void {
	const slots = findSlotsInShadowRoot(sr);
	for (const slot of slots) {
		if ((slot.getAttribute('name') ?? '') === slotName) {
			scheduleSlotChangeEvent(slot);
			return;
		}
	}
}

function findAssignedSlotForSlottable(
	sr: VirtualShadowRoot,
	node: VirtualNode,
): VirtualElement | null {
	const slots = findSlotsInShadowRoot(sr);
	if (sr.slotAssignment === 'manual') {
		for (const slot of slots) {
			const checker = (
				slot as unknown as {
					_hasManualAssignedNode?: (n: VirtualNode) => boolean;
				}
			)._hasManualAssignedNode;
			if (typeof checker === 'function' && checker.call(slot, node)) {
				return slot;
			}
		}
		return null;
	}
	const wanted =
		node instanceof VirtualElement
			? (node.getAttribute('slot') ?? '')
			: node.nodeType === NODE_TYPE.TEXT_NODE
				? ''
				: null;
	if (wanted === null) return null;
	for (const slot of slots) {
		const checker = (
			slot as unknown as {
				_hasManualAssignedNode?: (n: VirtualNode) => boolean;
			}
		)._hasManualAssignedNode;
		if (typeof checker === 'function' && checker.call(slot, node)) {
			return slot;
		}
		if ((slot.getAttribute('name') ?? '') === wanted) {
			return slot;
		}
	}
	return null;
}

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const XML_NAME_RE =
	// eslint-disable-next-line no-misleading-character-class
	/^[A-Za-z_\u00C0-\u02FF\u0370-\u1FFF\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD][A-Za-z0-9_.:\-\u00B7\u00C0-\u02FF\u0300-\u1FFF\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]*$/;

function equalsAsciiLower(a: string, lowerB: string): boolean {
	const len = a.length;
	if (len !== lowerB.length) return false;
	for (let i = 0; i < len; i++) {
		let ca = a.charCodeAt(i);
		if (ca >= 65 && ca <= 90) ca += 32;
		if (ca !== lowerB.charCodeAt(i)) return false;
	}
	return true;
}

const NON_ASCII_RE = /[\u0080-\uffff]/;

export function asciiLower(s: string): string {
	if (!NON_ASCII_RE.test(s)) return s.toLowerCase();
	const len = s.length;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			let out = s.slice(0, i) + String.fromCharCode(c + 32);
			let start = i + 1;
			for (let j = start; j < len; j++) {
				const cj = s.charCodeAt(j);
				if (cj >= 65 && cj <= 90) {
					if (j > start) out += s.slice(start, j);
					out += String.fromCharCode(cj + 32);
					start = j + 1;
				}
			}
			return start < len ? out + s.slice(start) : out;
		}
	}
	return s;
}

function isSimpleHtmlTagName(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (!((c0 >= 97 && c0 <= 122) || (c0 >= 65 && c0 <= 90))) return false;
	for (let i = 1; i < len; i++) {
		const c = s.charCodeAt(i);
		if (!(
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 45
		)) {
			return false;
		}
	}
	return s !== 'xmlns';
}

function validateAndExtractQName(
	method: string,
	namespaceURI: string | null | undefined,
	qualifiedName: string,
): {
	ns: string | null;
	prefix: string | null;
	localName: string;
	qname: string;
} {
	const qname = String(qualifiedName);
	if (!qname || !XML_NAME_RE.test(qname)) {
		throw createDOMException(
			`Failed to execute '${method}' on 'Document': The qualified name provided ('${qname}') contains invalid characters.`,
			'InvalidCharacterError',
		);
	}
	const ns =
		namespaceURI === null || namespaceURI === undefined || namespaceURI === ''
			? null
			: String(namespaceURI);
	const colon = qname.indexOf(':');
	let prefix: string | null = null;
	let localName = qname;
	if (colon >= 0) {
		prefix = qname.slice(0, colon);
		localName = qname.slice(colon + 1);
		if (!prefix || !localName || localName.includes(':')) {
			throw createDOMException(
				`Failed to execute '${method}' on 'Document': The qualified name provided ('${qname}') is not a valid QName.`,
				'NamespaceError',
			);
		}
	}
	if (prefix !== null && ns === null) {
		throw createDOMException(
			`Failed to execute '${method}' on 'Document': The namespace URI provided ('') is not valid for the namespace prefix provided ('${prefix}').`,
			'NamespaceError',
		);
	}
	if (prefix === 'xml' && ns !== XML_NS) {
		throw createDOMException(
			`Failed to execute '${method}' on 'Document': The namespace URI provided ('${ns ?? ''}') is not valid for the namespace prefix provided ('xml').`,
			'NamespaceError',
		);
	}
	if ((qname === 'xmlns' || prefix === 'xmlns') && ns !== XMLNS_NS) {
		throw createDOMException(
			`Failed to execute '${method}' on 'Document': The namespace URI provided ('${ns ?? ''}') is not valid for the namespace prefix provided ('xmlns').`,
			'NamespaceError',
		);
	}
	if (ns === XMLNS_NS && qname !== 'xmlns' && prefix !== 'xmlns') {
		throw createDOMException(
			`Failed to execute '${method}' on 'Document': The namespace URI provided ('${ns}') is not valid for the qualified name provided ('${qname}').`,
			'NamespaceError',
		);
	}
	return { ns, prefix, localName, qname };
}

function createDOMException(message: string, name: string): Error {
	if (typeof DOMException === 'function') {
		return new DOMException(message, name);
	}
	const err = new Error(message);
	err.name = name;
	return err;
}

function hitTestSubtreeElements(
	root: VirtualDocument | VirtualShadowRoot,
	x: number,
	y: number,
): VirtualElement[] {
	const hits: VirtualElement[] = [];
	const visit = (node: VirtualNode): void => {
		const children = node._childNodes;
		// Walk in reverse tree order so later (visually on-top) siblings and deeper
		// descendants appear first, matching CSSOM View elementsFromPoint ordering.
		for (let i = children.length - 1; i >= 0; i--) {
			const child = children[i];
			if (!(child instanceof VirtualElement)) continue;
			const tag = child.localName;
			if (
				tag === 'head' ||
				tag === 'script' ||
				tag === 'style' ||
				tag === 'meta' ||
				tag === 'link' ||
				tag === 'title' ||
				tag === 'template' ||
				tag === 'noscript'
			) {
				continue;
			}
			const rawDisplay = child.style.getPropertyValue('display');
			if (
				rawDisplay.length >= 4 &&
				rawDisplay !== 'block' &&
				rawDisplay !== 'flex' &&
				rawDisplay !== 'inline' &&
				rawDisplay !== 'grid' &&
				isAsciiNone(rawDisplay)
			) {
				continue;
			}
			visit(child);
			const rawPointerEvents = child.style.getPropertyValue('pointer-events');
			if (
				rawPointerEvents.length >= 4 &&
				rawPointerEvents !== 'auto' &&
				isAsciiNone(rawPointerEvents)
			) {
				continue;
			}
			const rawVisibility = child.style.getPropertyValue('visibility');
			if (
				rawVisibility.length >= 6 &&
				rawVisibility !== 'visible' &&
				rawVisibility !== 'collapse' &&
				(rawVisibility === 'hidden' ||
					(rawVisibility.length === 6
						? (rawVisibility.charCodeAt(0) | 32) === 104 &&
							rawVisibility.toLowerCase() === 'hidden'
						: rawVisibility.trim().toLowerCase() === 'hidden'))
			) {
				continue;
			}
			const rect = child.getBoundingClientRect();
			if (
				rect.width > 0 &&
				rect.height > 0 &&
				x >= rect.left &&
				x < rect.right &&
				y >= rect.top &&
				y < rect.bottom
			) {
				hits.push(child);
			}
		}
	};
	visit(root);
	return hits;
}

function isAsciiNone(raw: string): boolean {
	if (raw === 'none') return true;
	let s = 0;
	let e = raw.length;
	while (s < e && raw.charCodeAt(s) <= 32) s++;
	while (e > s && raw.charCodeAt(e - 1) <= 32) e--;
	return (
		e - s === 4 &&
		(raw.charCodeAt(s) | 32) === 110 &&
		(raw.charCodeAt(s + 1) | 32) === 111 &&
		(raw.charCodeAt(s + 2) | 32) === 110 &&
		(raw.charCodeAt(s + 3) | 32) === 101
	);
}

const docAutoPopoverStacks = new WeakMap<VirtualDocument, VirtualElement[]>();
const EMPTY_POPOVER_SET = new Set<VirtualElement>();
type PopoverSnapshot = Set<VirtualElement> | VirtualElement[];
const docPointerDownPopovers = new WeakMap<VirtualDocument, PopoverSnapshot>();
const docModalDialogStacks = new WeakMap<VirtualDocument, VirtualElement[]>();
const docPopoverHooks = new WeakMap<
	VirtualDocument,
	(el: VirtualElement, open: boolean) => void
>();
const docReconnectHooks = new WeakMap<
	VirtualDocument,
	{
		onMediaReconnect?: (el: VirtualElement) => void;
		onObserveReconnect?: (el: VirtualElement) => void;
		onShadowSheetReconnect?: (sr: VirtualShadowRoot) => void;
	}
>();

export type VirtualFocusEventCtor = new (
	type: string,
	init?: {
		bubbles?: boolean;
		cancelable?: boolean;
		composed?: boolean;
		relatedTarget?: VirtualEventTarget | null;
	},
) => VirtualEvent;

let virtualFocusEventCtor: VirtualFocusEventCtor | null = null;

/** @internal Registers VirtualFocusEvent so VirtualElement.focus/blur dispatch FocusEvents without circular imports. */
export function registerFocusEventConstructor(
	ctor: VirtualFocusEventCtor,
): void {
	virtualFocusEventCtor = ctor;
}

function createFocusEvent(
	type: string,
	bubbles: boolean,
	relatedTarget: VirtualEventTarget | null,
): VirtualEvent {
	if (virtualFocusEventCtor) {
		return new virtualFocusEventCtor(type, {
			bubbles,
			cancelable: false,
			composed: true,
			relatedTarget,
		});
	}
	const ev = new VirtualEvent(type, {
		bubbles,
		cancelable: false,
		composed: true,
	});
	Object.defineProperty(ev, 'relatedTarget', {
		value: relatedTarget,
		enumerable: true,
		configurable: true,
	});
	return ev;
}

export function setDocumentPopoverHook(
	doc: VirtualDocument,
	fn: ((el: VirtualElement, open: boolean) => void) | null,
): void {
	if (fn) docPopoverHooks.set(doc, fn);
	else docPopoverHooks.delete(doc);
}

export function setDocumentReconnectHooks(
	doc: VirtualDocument,
	hooks: {
		onMediaReconnect?: (el: VirtualElement) => void;
		onObserveReconnect?: (el: VirtualElement) => void;
		onShadowSheetReconnect?: (sr: VirtualShadowRoot) => void;
	} | null,
): void {
	if (hooks) docReconnectHooks.set(doc, hooks);
	else docReconnectHooks.delete(doc);
}

/** @internal */
export function registerOpenModalDialog(
	doc: VirtualDocument,
	dialog: VirtualElement,
): void {
	let stack = docModalDialogStacks.get(doc);
	if (!stack) {
		stack = [];
		docModalDialogStacks.set(doc, stack);
	}
	const idx = stack.indexOf(dialog);
	if (idx >= 0) stack.splice(idx, 1);
	stack.push(dialog);
}

/** @internal */
export function unregisterOpenModalDialog(
	doc: VirtualDocument,
	dialog: VirtualElement,
): void {
	const stack = docModalDialogStacks.get(doc);
	if (!stack) return;
	const idx = stack.indexOf(dialog);
	if (idx >= 0) stack.splice(idx, 1);
}

/** @internal */
export function getTopOpenModalDialog(
	doc: VirtualDocument,
): VirtualElement | null {
	const stack = docModalDialogStacks.get(doc);
	if (!stack || stack.length === 0) return null;
	return stack[stack.length - 1] ?? null;
}

function isShadowIncludingAncestor(
	ancestor: VirtualNode,
	node: VirtualNode,
): boolean {
	let cur: VirtualNode | null = node;
	while (cur) {
		if (cur === ancestor) return true;
		cur = cur instanceof VirtualShadowRoot ? cur.host : cur._parentNode;
	}
	return false;
}

/** @internal */
export function hideAllAutoPopovers(
	doc: VirtualDocument,
	keepContaining?: VirtualElement | null,
	keepAlso?: VirtualElement | null,
	onlyIn?: Set<VirtualElement> | VirtualElement[] | null,
): void {
	const stack = docAutoPopoverStacks.get(doc);
	if (!stack || stack.length === 0) return;
	for (let i = stack.length - 1; i >= 0; i--) {
		const pop = stack[i];
		if (!pop) continue;
		if (
			onlyIn &&
			!(Array.isArray(onlyIn) ? onlyIn.includes(pop) : onlyIn.has(pop))
		) {
			continue;
		}
		if (keepContaining && isShadowIncludingAncestor(pop, keepContaining)) {
			continue;
		}
		if (keepAlso && isShadowIncludingAncestor(pop, keepAlso)) {
			continue;
		}
		if (
			keepContaining &&
			pop._popoverInvoker &&
			isShadowIncludingAncestor(pop._popoverInvoker, keepContaining)
		) {
			continue;
		}
		pop._forceHidePopover(true);
	}
}

/** @internal */
export function hideTopAutoPopover(doc: VirtualDocument): boolean {
	const stack = docAutoPopoverStacks.get(doc);
	if (!stack || stack.length === 0) return false;
	const top = stack[stack.length - 1];
	if (!top) return false;
	top._forceHidePopover(true);
	return true;
}

function getStyleObserverMode(target: VirtualNode): 0 | 1 | 2 {
	const owningDoc =
		target instanceof VirtualDocument ? target : target._ownerDocument;
	if (
		!owningDoc ||
		owningDoc.isDisposed ||
		owningDoc._activeObserverCount <= 0
	) {
		return 0;
	}
	let current: VirtualNode | null = target;
	let isSubtree = false;
	let mode: 0 | 1 | 2 = 0;
	while (current) {
		const regs = current._observers;
		if (regs && regs.length > 0) {
			for (let i = 0; i < regs.length; i++) {
				const reg = regs[i];
				if (isSubtree && !reg.options.subtree) continue;
				if (!reg.options.attributes) continue;
				if (reg.filterSet && !reg.filterSet.has('style')) continue;
				if (reg.options.attributeOldValue) return 2;
				mode = 1;
			}
		}
		current = current.parentNode;
		isSubtree = true;
	}
	return mode;
}

const EMPTY_MUTATION_NODES: VirtualNode[] = Object.freeze(
	[],
) as unknown as VirtualNode[];

function notifyObservers(
	target: VirtualNode,
	record: VirtualMutationRecord,
): void {
	const owningDoc =
		target instanceof VirtualDocument ? target : target._ownerDocument;
	if (owningDoc?.isDisposed) return;
	let current: VirtualNode | null = target;
	let isSubtree = false;
	let firstObs: VirtualMutationObserver | null = null;
	let firstOld = false;
	let matched: Map<VirtualMutationObserver, boolean> | null = null;

	while (current) {
		const regs = current._observers;
		if (regs && regs.length > 0) {
			for (let i = 0; i < regs.length; i++) {
				const reg = regs[i];
				if (isSubtree && !reg.options.subtree) continue;

				if (record.type === 'childList' && !reg.options.childList) continue;
				if (record.type === 'attributes') {
					if (!reg.options.attributes) continue;
					if (
						reg.filterSet &&
						record.attributeName !== null &&
						!reg.filterSet.has(record.attributeName)
					) {
						continue;
					}
				}
				if (record.type === 'characterData' && !reg.options.characterData) {
					continue;
				}

				const wantOldValue =
					(record.type === 'attributes' &&
						Boolean(reg.options.attributeOldValue)) ||
					(record.type === 'characterData' &&
						Boolean(reg.options.characterDataOldValue));
				if (matched !== null) {
					const prevWant = matched.get(reg.observer) ?? false;
					matched.set(reg.observer, prevWant || wantOldValue);
				} else if (firstObs === null) {
					firstObs = reg.observer;
					firstOld = wantOldValue;
				} else if (firstObs === reg.observer) {
					if (wantOldValue) firstOld = true;
				} else {
					matched = new Map();
					matched.set(firstObs, firstOld);
					matched.set(reg.observer, wantOldValue);
				}
			}
		}
		current = current.parentNode;
		isSubtree = true;
	}

	if (firstObs === null) return;

	const exposedTarget =
		record.target instanceof VirtualDocument && record.target._exposedDocument
			? (record.target._exposedDocument as VirtualNode)
			: record.target;

	if (matched === null) {
		const delivered: VirtualMutationRecord = {
			...record,
			target: exposedTarget,
			attributeNamespace: record.attributeNamespace ?? null,
			oldValue: firstOld ? record.oldValue : null,
		};
		firstObs._enqueue(delivered);
		return;
	}

	for (const [observer, wantOldValue] of matched) {
		const delivered: VirtualMutationRecord = {
			...record,
			target: exposedTarget,
			attributeNamespace: record.attributeNamespace ?? null,
			oldValue: wantOldValue ? record.oldValue : null,
		};
		observer._enqueue(delivered);
	}
}

const documentFragmentInstances = new WeakSet<object>();
const shadowRootInstances = new WeakSet<object>();

function isVirtualDocumentFragmentLike(node: VirtualNode): boolean {
	if (!node || typeof node !== 'object') return false;
	if (node instanceof VirtualShadowRoot || shadowRootInstances.has(node)) {
		return false;
	}
	return (
		node instanceof VirtualDocumentFragment ||
		documentFragmentInstances.has(node) ||
		node.nodeType === NODE_TYPE.DOCUMENT_FRAGMENT_NODE
	);
}

function getOwningDocumentSafe(node: VirtualNode): VirtualDocument | null {
	if (typeof node._getOwningDocument === 'function') {
		return node._getOwningDocument();
	}
	return node._ownerDocument ?? null;
}

// Host-including inclusive ancestor check per DOM spec pre-insertion validity:
// crosses ShadowRoot.host and <template>.content host without changing contains().
function isHostIncludingInclusiveAncestor(
	ancestor: VirtualNode,
	descendant: VirtualNode,
): boolean {
	let cur: VirtualNode | null = descendant;
	while (cur) {
		if (cur === ancestor) return true;
		if (cur._parentNode) {
			cur = cur._parentNode;
		} else if (cur.nodeType === NODE_TYPE.DOCUMENT_FRAGMENT_NODE) {
			const frag = cur as {
				host?: VirtualNode | null;
				_templateHost?: VirtualNode | null;
			};
			cur = frag.host ?? frag._templateHost ?? null;
		} else {
			return false;
		}
	}
	return false;
}

const EMPTY_CHILD_NODES: VirtualNode[] = Object.freeze(
	[],
) as unknown as VirtualNode[];
class VirtualAttrMap extends Map<string, string> {
	get length(): number {
		return this.size;
	}

	item(index: number): { name: string; value: string } | null {
		const i = index | 0;
		if (i < 0 || i >= this.size) return null;
		let idx = 0;
		for (const [name, value] of this) {
			if (idx === i) return { name, value };
			idx++;
		}
		return null;
	}

	getNamedItem(name: string): { name: string; value: string } | null {
		const key = String(name);
		const value = this.get(key);
		return value === undefined ? null : { name: key, value };
	}
}

type VirtualAttrNode = {
	nodeType: 2;
	name: string;
	nodeName: string;
	localName: string;
	namespaceURI?: string | null;
	prefix?: string | null;
	value: string;
	nodeValue: string;
	textContent: string;
	specified: true;
	ownerElement: VirtualElement | null;
	ownerDocument: VirtualDocument | null;
};

function createAttributesProxy(
	owner: VirtualElement,
): ReadonlyMap<string, string> {
	const proxyTarget = {
		get length(): number {
			return owner._attrMap.size;
		},
		get size(): number {
			return owner._attrMap.size;
		},
		item(index: number): VirtualAttrNode | null {
			const i = index | 0;
			const map = owner._attrMap;
			if (i < 0 || i >= map.size) return null;
			let idx = 0;
			for (const key of map.keys()) {
				if (idx === i) return owner.getAttributeNode(key);
				idx++;
			}
			return null;
		},
		getNamedItem(name: string): VirtualAttrNode | null {
			return owner.getAttributeNode(String(name));
		},
		getNamedItemNS(
			namespace: string | null,
			localName: string,
		): VirtualAttrNode | null {
			return owner.getAttributeNodeNS(namespace, String(localName));
		},
		setNamedItem(
			attr: {
				name?: unknown;
				value?: unknown;
				ownerElement?: unknown;
				namespaceURI?: unknown;
				localName?: unknown;
			} | null,
		): VirtualAttrNode | null {
			return owner.setAttributeNode(attr);
		},
		setNamedItemNS(
			attr: {
				name?: unknown;
				value?: unknown;
				ownerElement?: unknown;
				namespaceURI?: unknown;
				localName?: unknown;
			} | null,
		): VirtualAttrNode | null {
			return owner.setAttributeNodeNS(attr);
		},
		removeNamedItem(name: string): VirtualAttrNode {
			const qname = String(name);
			const existing = owner.getAttributeNode(qname);
			if (!existing) {
				throw createDOMException(
					`Failed to execute 'removeNamedItem' on 'NamedNodeMap': No node named '${qname}' found.`,
					'NotFoundError',
				);
			}
			return owner.removeAttributeNode(existing);
		},
		removeNamedItemNS(
			namespace: string | null,
			localName: string,
		): VirtualAttrNode {
			const local = String(localName);
			const existing = owner.getAttributeNodeNS(namespace, local);
			if (!existing) {
				throw createDOMException(
					`Failed to execute 'removeNamedItemNS' on 'NamedNodeMap': No node named '${local}' found.`,
					'NotFoundError',
				);
			}
			return owner.removeAttributeNode(existing);
		},
		get(name: string): string | undefined {
			return owner._attrMap.get(name);
		},
		has(name: string): boolean {
			return owner._attrMap.has(name);
		},
		keys(): IterableIterator<string> {
			return owner._attrMap.keys();
		},
		values(): IterableIterator<string> {
			return owner._attrMap.values();
		},
		entries(): IterableIterator<[string, string]> {
			return owner._attrMap.entries();
		},
		forEach(
			cb: (
				value: string,
				key: string,
				map: ReadonlyMap<string, string>,
			) => void,
			thisArg?: unknown,
		): void {
			owner._attrMap.forEach(cb, thisArg);
		},
		[Symbol.iterator](): IterableIterator<VirtualAttrNode> {
			const map = owner._attrMap;
			const iter = map.keys();
			return {
				next(): IteratorResult<VirtualAttrNode> {
					for (;;) {
						const step = iter.next();
						if (step.done) return { value: undefined, done: true };
						const node = owner.getAttributeNode(step.value);
						if (node) return { value: node, done: false };
					}
				},
				[Symbol.iterator]() {
					return this;
				},
			};
		},
	};
	return new Proxy(proxyTarget, {
		get(target, prop, receiver) {
			if (typeof prop === 'string') {
				const idx = Number(prop);
				if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
					return target.item(idx) ?? undefined;
				}
			}
			return Reflect.get(target, prop, receiver);
		},
	}) as unknown as ReadonlyMap<string, string>;
}

const EMPTY_ATTRS_MAP: ReadonlyMap<string, string> = new VirtualAttrMap();

export abstract class VirtualNode extends VirtualEventTarget {
	readonly nodeId: number;
	abstract readonly nodeType: number;
	abstract readonly nodeName: string;

	/** @internal */
	_ownerDocument: VirtualDocument | null;
	/** @internal */
	declare _parentNode: VirtualNode | null;
	/** @internal */
	declare _childNodes: VirtualNode[];

	/** @internal */
	declare _observers: ObserverRegistration[] | null;
	/** @internal */
	declare _prevSibling: VirtualNode | null;
	/** @internal */
	declare _nextSibling: VirtualNode | null;
	/** @internal */
	declare _childIndex: number;
	/** @internal */
	declare _ownStyleVer: number;
	/** @internal */
	declare _childListVer: number;
	/** @internal */
	declare _needsHostRecreate: boolean;
	/** @internal True when this node is attached to its current parent on the host. */
	declare _hostChildSynced: boolean;
	/** @internal True when this node is connected to a document (O(1) isConnected). */
	declare _connected: boolean;
	/** @internal True when this node has an entry in detachedStrongFallback or detachedNodesById. */
	declare _detachedTracked: boolean;

	protected constructor(ownerDocument: VirtualDocument | null, nodeId: number) {
		super();
		this._ownerDocument = ownerDocument;
		this.nodeId = nodeId;
	}

	get ownerDocument(): VirtualDocument | null {
		if (!this._ownerDocument) return null;
		return (
			(this._ownerDocument._exposedDocument as VirtualDocument | null) ??
			this._ownerDocument
		);
	}

	get parentNode(): VirtualNode | null {
		return this._parentNode;
	}

	get childNodes(): VirtualNode[] {
		return this._childNodes;
	}

	/** @internal */
	_ensureChildNodes(): VirtualNode[] {
		if (this._childNodes === EMPTY_CHILD_NODES) {
			this._childNodes = [];
		}
		return this._childNodes;
	}

	get baseURI(): string {
		const doc = this._getOwningDocument();
		return doc ? doc.baseURI : 'about:blank';
	}

	getRootNode(options?: { composed?: boolean }): VirtualNode {
		const composed = Boolean(options?.composed);
		let cur: VirtualNode | null =
			this._parentNode ??
			(composed && this instanceof VirtualShadowRoot ? this.host : null);
		if (!cur) {
			return this instanceof VirtualDocument && this._exposedDocument
				? (this._exposedDocument as VirtualNode)
				: this;
		}
		while (true) {
			if (cur._parentNode) {
				cur = cur._parentNode;
				continue;
			}
			if (composed && cur instanceof VirtualShadowRoot) {
				cur = cur.host;
				continue;
			}
			return cur instanceof VirtualDocument && cur._exposedDocument
				? (cur._exposedDocument as VirtualNode)
				: cur;
		}
	}

	/** @internal */
	_addObserver(reg: ObserverRegistration): void {
		if (!this._observers) this._observers = [];
		this._observers.push(reg);
		this._getOwningDocument()._activeObserverCount++;
	}

	/** @internal */
	_removeObserver(reg: ObserverRegistration): void {
		if (!this._observers) return;
		const idx = this._observers.indexOf(reg);
		if (idx >= 0) {
			this._observers.splice(idx, 1);
			const doc = this._getOwningDocument();
			if (doc._activeObserverCount > 0) doc._activeObserverCount--;
		}
	}

	/** @internal */
	_getOwningDocument(): VirtualDocument {
		if (this instanceof VirtualDocument) {
			return this;
		}
		return this._ownerDocument!;
	}

	get parentElement(): VirtualElement | null {
		return this._parentNode instanceof VirtualElement ? this._parentNode : null;
	}

	get firstChild(): VirtualNode | null {
		return this._childNodes.length > 0 ? this._childNodes[0] : null;
	}

	get lastChild(): VirtualNode | null {
		return this._childNodes.length > 0
			? this._childNodes[this._childNodes.length - 1]
			: null;
	}

	get previousSibling(): VirtualNode | null {
		return this._prevSibling;
	}

	get nextSibling(): VirtualNode | null {
		return this._nextSibling;
	}

	get isConnected(): boolean {
		return this._connected;
	}

	/** @internal */
	_isInLightDocument(): boolean {
		if (!this._connected) return false;
		if (this.nodeType === NODE_TYPE.DOCUMENT_NODE) return true;
		if (this._ownerDocument && this._ownerDocument._shadowRoots.size === 0) {
			return true;
		}
		let cur: VirtualNode | null = this._parentNode;
		while (cur) {
			if (cur.nodeType === NODE_TYPE.DOCUMENT_NODE) return true;
			cur = cur._parentNode;
		}
		return false;
	}

	get nodeValue(): string | null {
		return null;
	}

	set nodeValue(_value: string | null) {}

	hasChildNodes(): boolean {
		return this._childNodes.length > 0;
	}

	contains(other: VirtualNode | null): boolean {
		if (!other) return false;
		let cur: VirtualNode | null = other;
		while (cur) {
			if (cur === this) return true;
			cur = cur._parentNode;
		}
		return false;
	}

	isSameNode(other: VirtualNode | null): boolean {
		return this === other;
	}

	isEqualNode(other: VirtualNode | null): boolean {
		if (!other) return false;
		if (this === other) return true;
		if (this.nodeType !== other.nodeType) return false;
		if (this.nodeType === NODE_TYPE.ELEMENT_NODE) {
			const a = this as unknown as VirtualElement;
			const b = other as unknown as VirtualElement;
			if (
				a.localName !== b.localName ||
				a.tagName !== b.tagName ||
				a.namespaceURI !== b.namespaceURI ||
				a.prefix !== b.prefix
			) {
				return false;
			}
			const attrsA = a._attrMap;
			const attrsB = b._attrMap;
			if (attrsA.size !== attrsB.size) return false;
			for (const [k, v] of attrsA) {
				const vb = attrsB.get(k);
				if (vb !== v || (vb === undefined && !attrsB.has(k))) return false;
			}
		} else if (
			this.nodeType === NODE_TYPE.TEXT_NODE ||
			this.nodeType === NODE_TYPE.COMMENT_NODE ||
			this.nodeType === 4
		) {
			if (this._getTextContent() !== other._getTextContent()) return false;
			return true;
		} else if (this.nodeName !== other.nodeName) {
			return false;
		}
		const len = this._childNodes.length;
		if (len !== other._childNodes.length) return false;
		for (let i = 0; i < len; i++) {
			if (!this._childNodes[i].isEqualNode(other._childNodes[i])) {
				return false;
			}
		}
		return true;
	}

	compareDocumentPosition(other: VirtualNode | null): number {
		if (this === other) return 0;
		if (!other || typeof other !== 'object') {
			return 1 | 32 | 2;
		}
		const pathA: VirtualNode[] = [this];
		for (let cur = this._parentNode; cur; cur = cur._parentNode) {
			pathA.push(cur);
		}
		const pathB: VirtualNode[] = [];
		for (let cur: VirtualNode | null = other; cur; cur = cur._parentNode) {
			pathB.push(cur);
		}
		const rootA = pathA[pathA.length - 1];
		const rootB = pathB[pathB.length - 1];
		if (rootA !== rootB) {
			return 1 | 32 | (this.nodeId < other.nodeId ? 4 : 2);
		}
		let i = pathA.length - 1;
		let j = pathB.length - 1;
		while (i >= 0 && j >= 0 && pathA[i] === pathB[j]) {
			i--;
			j--;
		}
		if (i < 0) return 16 | 4;
		if (j < 0) return 8 | 2;
		const parent = pathA[i + 1];
		const idxA = parent._childNodes.indexOf(pathA[i]);
		const idxB = parent._childNodes.indexOf(pathB[j]);
		return idxA < idxB ? 4 : 2;
	}

	get textContent(): string | null {
		return this._getTextContent();
	}

	set textContent(value: string) {
		this._setTextContent(value === null || value === undefined ? '' : value);
	}

	/** @internal */
	_getTextContent(): string | null {
		return '';
	}

	/** @internal */
	_setTextContent(_value: string): void {}

	/** @internal */
	_onDefaultEventAction(_event: VirtualEvent): void {}

	abstract cloneNode(deep?: boolean): VirtualNode;

	/** @internal */
	_cloneNodeInternal(deep = false): VirtualNode {
		return this.cloneNode(deep);
	}

	normalize(): void {
		let i = 0;
		while (i < this._childNodes.length) {
			const child = this._childNodes[i];
			if (child.nodeType === NODE_TYPE.TEXT_NODE) {
				const textNode = child as VirtualText;
				if (textNode.data.length === 0) {
					this.removeChild(textNode);
					continue;
				}
				let merged = textNode.data;
				while (
					i + 1 < this._childNodes.length &&
					this._childNodes[i + 1].nodeType === NODE_TYPE.TEXT_NODE
				) {
					const toRemove = this._childNodes[i + 1] as VirtualText;
					merged += toRemove.data;
					this.removeChild(toRemove);
				}
				if (merged !== textNode.data) {
					textNode.data = merged;
				}
				i++;
				continue;
			}
			if (child._childNodes.length > 0) {
				child.normalize();
			}
			i++;
		}
	}

	private assertSameDocument(
		child: VirtualNode,
		ignoredChild: VirtualNode | null = null,
	): void {
		const fastDoc = this._ownerDocument;
		if (!(fastDoc !== null && fastDoc === child._ownerDocument)) {
			const myDoc = this._getOwningDocument();
			const childDoc = getOwningDocumentSafe(child);
			if (myDoc && childDoc && myDoc !== childDoc) {
				let rootA: VirtualDocument | null = myDoc;
				while (rootA._inertParentDoc) rootA = rootA._inertParentDoc;
				let rootB: VirtualDocument | null = childDoc;
				while (rootB._inertParentDoc) rootB = rootB._inertParentDoc;
				const sameOrigin =
					rootA === rootB ||
					rootA.url === rootB.url ||
					!rootB.url ||
					rootB.url === 'about:blank';
				if (sameOrigin) {
					if (!isVirtualDocumentFragmentLike(child)) {
						myDoc.adoptNode(child);
					}
				} else {
					throw new Error(
						'Cross-document node access denied: node belongs to a different VirtualDocument',
					);
				}
			}
		}
		if (
			this.nodeType === NODE_TYPE.TEXT_NODE ||
			this.nodeType === NODE_TYPE.COMMENT_NODE
		) {
			throw createDOMException(
				'HierarchyRequestError: text and comment nodes cannot have children',
				'HierarchyRequestError',
			);
		}
		if (child.nodeType === NODE_TYPE.DOCUMENT_NODE) {
			throw createDOMException(
				'HierarchyRequestError: cannot insert a VirtualDocument node',
				'HierarchyRequestError',
			);
		}
		if (child instanceof VirtualShadowRoot) {
			throw createDOMException(
				'HierarchyRequestError: cannot insert a ShadowRoot node',
				'HierarchyRequestError',
			);
		}
		if (isHostIncludingInclusiveAncestor(child, this)) {
			throw createDOMException(
				'HierarchyRequestError: cannot insert an ancestor node',
				'HierarchyRequestError',
			);
		}
		if (this.nodeType === NODE_TYPE.DOCUMENT_NODE) {
			if (child.nodeType === NODE_TYPE.TEXT_NODE) {
				throw createDOMException(
					'HierarchyRequestError: Text nodes cannot be inserted directly into a Document.',
					'HierarchyRequestError',
				);
			}
			if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
				for (let i = 0; i < this._childNodes.length; i++) {
					const existing = this._childNodes[i];
					if (
						existing.nodeType === NODE_TYPE.ELEMENT_NODE &&
						existing !== child &&
						existing !== ignoredChild
					) {
						throw createDOMException(
							'HierarchyRequestError: Only one element on document allowed.',
							'HierarchyRequestError',
						);
					}
				}
			} else if (child.nodeType === NODE_TYPE.DOCUMENT_FRAGMENT_NODE) {
				let fragElCount = 0;
				let fragDoctypeCount = 0;
				const fragKids = child._childNodes;
				for (let i = 0; i < fragKids.length; i++) {
					const fk = fragKids[i];
					if (fk.nodeType === NODE_TYPE.TEXT_NODE) {
						throw createDOMException(
							'HierarchyRequestError: Text nodes cannot be inserted directly into a Document.',
							'HierarchyRequestError',
						);
					}
					if (fk.nodeType === NODE_TYPE.ELEMENT_NODE) {
						fragElCount++;
						if (fragElCount > 1) {
							throw createDOMException(
								'HierarchyRequestError: Only one element on document allowed.',
								'HierarchyRequestError',
							);
						}
					} else if (fk.nodeType === 10) {
						fragDoctypeCount++;
						if (fragDoctypeCount > 1) {
							throw createDOMException(
								'HierarchyRequestError: Only one doctype on document allowed.',
								'HierarchyRequestError',
							);
						}
					}
				}
				if (fragElCount === 1 || fragDoctypeCount === 1) {
					for (let i = 0; i < this._childNodes.length; i++) {
						const existing = this._childNodes[i];
						if (existing === ignoredChild) continue;
						if (
							fragElCount === 1 &&
							existing.nodeType === NODE_TYPE.ELEMENT_NODE
						) {
							throw createDOMException(
								'HierarchyRequestError: Only one element on document allowed.',
								'HierarchyRequestError',
							);
						}
						if (fragDoctypeCount === 1 && existing.nodeType === 10) {
							throw createDOMException(
								'HierarchyRequestError: Only one doctype on document allowed.',
								'HierarchyRequestError',
							);
						}
					}
				}
			}
		}
	}

	appendChild<T extends VirtualNode>(node: T): T {
		return this._insertBeforeInternal(node, null);
	}

	/** @internal */
	_appendParsedChild(child: VirtualNode, doc: VirtualDocument): void {
		if (this.isConnected) {
			this._insertBeforeInternal(child, null);
			return;
		}
		const children = this._ensureChildNodes();
		const idx = children.length;
		const prev = idx > 0 ? children[idx - 1] : null;
		child._parentNode = this;
		child._childIndex = idx;
		child._prevSibling = prev;
		child._nextSibling = null;
		if (prev !== null) prev._nextSibling = child;
		children.push(child);
		if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
			doc._fragmentIdCacheVer++;
			doc._detachedChildVersion++;
		}
		if (idx === 0) this._ownStyleVer++;
		if (this instanceof VirtualElement && this._vdomShadowRoot) {
			const sn =
				child instanceof VirtualElement
					? (child.getAttribute('slot') ?? '')
					: child.nodeType === NODE_TYPE.TEXT_NODE
						? ''
						: null;
			if (sn !== null) notifyShadowSlotsForName(this._vdomShadowRoot, sn);
		}
	}

	private _reindexChildren(startIdx: number): void {
		for (let i = startIdx; i < this._childNodes.length; i++) {
			this._childNodes[i]._childIndex = i;
		}
	}

	insertBefore<T extends VirtualNode>(
		node: T,
		referenceNode: VirtualNode | null | undefined = null,
	): T {
		return this._insertBeforeInternal(node, referenceNode);
	}

	/** @internal */
	_insertBeforeInternal<T extends VirtualNode>(
		node: T,
		referenceNode: VirtualNode | null | undefined = null,
		ignoredChild: VirtualNode | null = null,
	): T {
		this.assertSameDocument(node, ignoredChild);
		const doc = this._getOwningDocument();
		referenceNode = referenceNode ?? null;

		let refIndex = this._childNodes.length;
		if (referenceNode !== null) {
			if (referenceNode._parentNode !== this || referenceNode._childIndex < 0) {
				throw createDOMException(
					'NotFoundError: referenceNode is not a child of this node',
					'NotFoundError',
				);
			}
			refIndex = referenceNode._childIndex;
			if (node === referenceNode) {
				return node;
			}
		}

		// Re-inserting an existing child immediately before its next sibling
		// (or appending the last child) is a no-op when no observers watch it.
		if (
			node._parentNode === this &&
			doc._activeObserverCount === 0 &&
			node._childIndex === refIndex - 1
		) {
			return node;
		}

		if (
			node.nodeType !== NODE_TYPE.ELEMENT_NODE &&
			isVirtualDocumentFragmentLike(node)
		) {
			const fragChildren = Array.isArray(node._childNodes)
				? node._childNodes
				: [];
			const movingLen = fragChildren.length;
			if (movingLen === 0) return node;
			const moving = fragChildren.slice();
			const prevSibling = refIndex > 0 ? this._childNodes[refIndex - 1] : null;
			const nextSibling = referenceNode;
			const wasEmpty = this._childNodes.length === 0;
			const children = this._ensureChildNodes();
			const appendAtEnd = refIndex === children.length;
			let hasElement = false;

			fragChildren.length = 0;
			for (let i = 0; i < movingLen; i++) {
				const child = moving[i];
				if (doc && child._getOwningDocument() !== doc) {
					child._parentNode = null;
					child._prevSibling = null;
					child._nextSibling = null;
					child._childIndex = -1;
					doc.adoptNode(child);
				}
				child._parentNode = this;
				child._prevSibling = i === 0 ? prevSibling : moving[i - 1];
				child._nextSibling = i === movingLen - 1 ? nextSibling : moving[i + 1];
				if (appendAtEnd) {
					child._childIndex = refIndex + i;
					children.push(child);
				}
				if (!hasElement && child.nodeType === NODE_TYPE.ELEMENT_NODE) {
					hasElement = true;
				}
			}
			if (prevSibling) prevSibling._nextSibling = moving[0];
			if (nextSibling) nextSibling._prevSibling = moving[movingLen - 1];
			if (!appendAtEnd) {
				const tail = children.slice(refIndex);
				children.length = refIndex;
				for (let i = 0; i < movingLen; i++) {
					children.push(moving[i]);
				}
				for (let i = 0; i < tail.length; i++) {
					children.push(tail[i]);
				}
				this._reindexChildren(refIndex);
			}
			this._childListVer++;
			if (hasElement) {
				if (this.isConnected) doc._bumpSelectorCache();
				else {
					doc._fragmentIdCacheVer++;
					doc._detachedChildVersion++;
				}
			}
			if (!this.isConnected) {
				for (let i = 0; i < moving.length; i++) {
					doc._untrackDetachedChild(moving[i]);
				}
			}
			if (wasEmpty && this._childNodes.length > 0) this._ownStyleVer++;

			if (this.isConnected) {
				// Emit attach mutations before connectedCallback runs so a
				// layout-triggered flushMutations() inside connectedCallback
				// never sees the node still detached on ViewportHost.
				const connectQueue: VirtualElement[] | null = doc._needsConnectQueue()
					? []
					: null;
				const emitLive = doc._hasLiveMutationSink();
				doc._insertBatchDepth++;
				try {
					for (let i = 0; i < movingLen; i++) {
						const child = moving[i];
						doc._prepareSubtreeConnected(child, connectQueue);
						if (emitLive) {
							if (referenceNode) {
								doc._emitMutation({
									kind: 'insertBefore',
									parentId: this.nodeId,
									childId: child.nodeId,
									refId: referenceNode.nodeId,
								});
							} else {
								doc._emitMutation({
									kind: 'append',
									parentId: this.nodeId,
									childId: child.nodeId,
								});
							}
						} else {
							doc._layoutMutationVersion++;
						}
						child._hostChildSynced = true;
					}
				} finally {
					doc._insertBatchDepth--;
					if (doc._insertBatchDepth === 0 && doc._onInsertBatchDone) {
						doc._onInsertBatchDone();
					}
				}
				if (connectQueue && connectQueue.length > 0) {
					doc._runSubtreeConnectedCallbacks(connectQueue);
				}
			}

			if (this instanceof VirtualElement && this._vdomShadowRoot) {
				for (const child of moving) {
					const sn =
						child instanceof VirtualElement
							? (child.getAttribute('slot') ?? '')
							: child.nodeType === NODE_TYPE.TEXT_NODE
								? ''
								: null;
					if (sn !== null) notifyShadowSlotsForName(this._vdomShadowRoot, sn);
				}
			}
			if (doc._inHtmlParseDepth === 0) {
				const root =
					this instanceof VirtualShadowRoot
						? this
						: doc._shadowRoots.size > 0
							? this.getRootNode()
							: null;
				if (root instanceof VirtualShadowRoot) {
					for (const child of moving) {
						if (child instanceof VirtualElement) {
							if (child.localName === 'slot') {
								scheduleSlotChangeEvent(child);
							} else if (child._childNodes.length > 0) {
								for (const s of getElementsByTagNameIn(child, 'slot')) {
									scheduleSlotChangeEvent(s);
								}
							}
						}
					}
				}
			}
			if (
				this instanceof VirtualElement &&
				this.localName === 'title' &&
				this.isConnected
			) {
				doc._notifyTitleMaybeChanged();
			}

			if (doc._activeObserverCount > 0) {
				notifyObservers(this, {
					type: 'childList',
					target: this,
					addedNodes: moving,
					removedNodes: [],
					previousSibling: prevSibling,
					nextSibling,
					attributeName: null,
					oldValue: null,
				});
			}
			return node;
		}

		if (node._parentNode) {
			node._parentNode.removeChild(node);
			if (referenceNode !== null) {
				refIndex = referenceNode._childIndex;
			} else {
				refIndex = this._childNodes.length;
			}
		}

		const prevSibling = refIndex > 0 ? this._childNodes[refIndex - 1] : null;
		const nextSibling = referenceNode;

		node._parentNode = this;
		node._prevSibling = prevSibling;
		node._nextSibling = nextSibling;
		if (prevSibling) prevSibling._nextSibling = node;
		if (nextSibling) nextSibling._prevSibling = node;
		const wasEmpty = this._childNodes.length === 0;
		const children = this._ensureChildNodes();
		if (refIndex === children.length) {
			node._childIndex = refIndex;
			children.push(node);
		} else {
			children.splice(refIndex, 0, node);
			this._reindexChildren(refIndex);
		}
		this._childListVer++;
		if (node.nodeType === NODE_TYPE.ELEMENT_NODE) {
			if (this.isConnected) doc._bumpSelectorCache();
			else {
				doc._fragmentIdCacheVer++;
				doc._detachedChildVersion++;
			}
		}
		if (!this.isConnected) {
			doc._untrackDetachedChild(node);
		}
		if (wasEmpty) this._ownStyleVer++;

		if (this.isConnected) {
			// Emit attach mutation before connectedCallback runs so a
			// layout-triggered flushMutations() inside connectedCallback
			// never sees a re-attached node still detached on ViewportHost.
			const connectQueue: VirtualElement[] | null = doc._needsConnectQueue()
				? []
				: null;
			doc._prepareSubtreeConnected(node, connectQueue);
			if (doc._hasLiveMutationSink()) {
				if (referenceNode) {
					doc._emitMutation({
						kind: 'insertBefore',
						parentId: this.nodeId,
						childId: node.nodeId,
						refId: referenceNode.nodeId,
					});
				} else {
					doc._emitMutation({
						kind: 'append',
						parentId: this.nodeId,
						childId: node.nodeId,
					});
				}
			} else {
				doc._layoutMutationVersion++;
			}
			node._hostChildSynced = true;
			if (connectQueue && connectQueue.length > 0) {
				doc._runSubtreeConnectedCallbacks(connectQueue);
			}
		}

		if (this instanceof VirtualElement && this._vdomShadowRoot) {
			const sn =
				node instanceof VirtualElement
					? (node.getAttribute('slot') ?? '')
					: node.nodeType === NODE_TYPE.TEXT_NODE
						? ''
						: null;
			if (sn !== null) notifyShadowSlotsForName(this._vdomShadowRoot, sn);
		}
		if (
			node instanceof VirtualElement &&
			doc._inHtmlParseDepth === 0 &&
			(node.localName === 'slot' || node._childNodes.length > 0)
		) {
			const root =
				this instanceof VirtualShadowRoot
					? this
					: doc._shadowRoots.size > 0
						? this.getRootNode()
						: null;
			if (root instanceof VirtualShadowRoot) {
				if (node.localName === 'slot') {
					scheduleSlotChangeEvent(node);
				} else {
					for (const s of getElementsByTagNameIn(node, 'slot')) {
						scheduleSlotChangeEvent(s);
					}
				}
			}
		}
		if (
			this instanceof VirtualElement &&
			this.localName === 'title' &&
			this.isConnected
		) {
			doc._notifyTitleMaybeChanged();
		}

		if (doc._activeObserverCount > 0) {
			notifyObservers(this, {
				type: 'childList',
				target: this,
				addedNodes: [node],
				removedNodes: [],
				previousSibling: prevSibling,
				nextSibling,
				attributeName: null,
				oldValue: null,
			});
		}

		return node;
	}

	removeChild<T extends VirtualNode>(child: T): T {
		if (child._parentNode !== this || child._childIndex < 0) {
			throw createDOMException(
				'NotFoundError: child is not a child of this node',
				'NotFoundError',
			);
		}
		const idx = child._childIndex;
		const prevSibling = child._prevSibling;
		const nextSibling = child._nextSibling;
		const wasConnected = this.isConnected;
		const doc = this._getOwningDocument();

		const children = this._childNodes;
		const len = children.length;
		if (len <= 1) {
			this._childNodes = EMPTY_CHILD_NODES;
		} else if (idx === len - 1) {
			children.pop();
		} else {
			children.splice(idx, 1);
			this._reindexChildren(idx);
		}
		if (prevSibling) prevSibling._nextSibling = nextSibling;
		if (nextSibling) nextSibling._prevSibling = prevSibling;
		child._prevSibling = null;
		child._nextSibling = null;
		child._childIndex = -1;
		child._parentNode = null;
		this._childListVer++;
		if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
			if (wasConnected) doc._bumpSelectorCache();
			else {
				doc._fragmentIdCacheVer++;
				doc._detachedChildVersion++;
			}
		}
		if (this._childNodes.length === 0) this._ownStyleVer++;

		if (wasConnected) {
			child._hostChildSynced = false;
			doc._onSubtreeDisconnected(child);
			if (doc._hasLiveMutationSink()) {
				doc._emitMutation({
					kind: 'remove',
					parentId: this.nodeId,
					childId: child.nodeId,
				});
			} else {
				doc._layoutMutationVersion++;
			}
		} else {
			if (!child._detachedTracked && child.nodeId !== 0) {
				doc.registerDetachedNode(child);
			}
			if (doc._isPendingRemovedFromHost(this)) {
				child._hostChildSynced = false;
				if (doc._hasLiveMutationSink()) {
					doc._emitMutation({
						kind: 'remove',
						parentId: this.nodeId,
						childId: child.nodeId,
					});
				} else {
					doc._layoutMutationVersion++;
				}
			}
		}

		if (this instanceof VirtualElement && this._vdomShadowRoot) {
			const sn =
				child instanceof VirtualElement
					? (child.getAttribute('slot') ?? '')
					: child.nodeType === NODE_TYPE.TEXT_NODE
						? ''
						: null;
			if (sn !== null) notifyShadowSlotsForName(this._vdomShadowRoot, sn);
		}
		if (
			this instanceof VirtualElement &&
			this.localName === 'title' &&
			this.isConnected
		) {
			doc._notifyTitleMaybeChanged();
		}

		if (doc._activeObserverCount > 0) {
			notifyObservers(this, {
				type: 'childList',
				target: this,
				addedNodes: [],
				removedNodes: [child],
				previousSibling: prevSibling,
				nextSibling,
				attributeName: null,
				oldValue: null,
			});
		}

		return child;
	}

	/** @internal */
	_removeAllChildren(): void {
		const children = this._childNodes;
		const len = children.length;
		if (len === 0) return;
		const doc = this._getOwningDocument();
		if (
			len === 1 ||
			doc._activeObserverCount > 0 ||
			(this.nodeType === NODE_TYPE.ELEMENT_NODE &&
				((this as unknown as VirtualElement)._vdomShadowRoot !== null ||
					(this as unknown as VirtualElement).localName === 'title'))
		) {
			while (this._childNodes.length > 0) {
				this.removeChild(this._childNodes[this._childNodes.length - 1]);
			}
			return;
		}
		const wasConnected = this.isConnected;
		const pendingParent = !wasConnected && doc._isPendingRemovedFromHost(this);
		const emitLive = doc._hasLiveMutationSink();
		let hasElement = false;
		for (let i = len - 1; i >= 0; i--) {
			const child = children[i];
			child._prevSibling = null;
			child._nextSibling = null;
			child._childIndex = -1;
			child._parentNode = null;
			if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
				hasElement = true;
			}
			if (wasConnected) {
				child._hostChildSynced = false;
				doc._onSubtreeDisconnected(child);
				if (emitLive) {
					doc._emitMutation({
						kind: 'remove',
						parentId: this.nodeId,
						childId: child.nodeId,
					});
				} else {
					doc._layoutMutationVersion++;
				}
			} else if (pendingParent) {
				child._hostChildSynced = false;
				if (emitLive) {
					doc._emitMutation({
						kind: 'remove',
						parentId: this.nodeId,
						childId: child.nodeId,
					});
				} else {
					doc._layoutMutationVersion++;
				}
			}
		}
		this._childNodes = EMPTY_CHILD_NODES;
		this._childListVer++;
		this._ownStyleVer++;
		if (hasElement) {
			if (wasConnected) doc._bumpSelectorCache();
			else {
				doc._fragmentIdCacheVer++;
				doc._detachedChildVersion++;
			}
		}
	}

	replaceChild<T extends VirtualNode>(newChild: VirtualNode, oldChild: T): T {
		if (oldChild._parentNode !== this || oldChild._childIndex < 0) {
			throw createDOMException(
				'NotFoundError: oldChild is not a child of this node',
				'NotFoundError',
			);
		}
		if (newChild === oldChild) return oldChild;
		this._insertBeforeInternal(newChild, oldChild, oldChild);
		return this.removeChild(oldChild);
	}

	append(...nodes: (VirtualNode | string)[]): void {
		const len = nodes.length;
		if (len === 0) return;
		const doc = this._getOwningDocument();
		if (len === 1) {
			const single = nodes[0];
			this.appendChild(
				typeof single === 'string' ? doc.createTextNode(single) : single,
			);
			return;
		}
		if (doc._activeObserverCount > 0) {
			const payload = nodesToFragment(nodes, doc);
			if (payload) this.appendChild(payload);
			return;
		}
		for (let i = 0; i < len; i++) {
			const item = nodes[i];
			this.appendChild(
				typeof item === 'string' ? doc.createTextNode(item) : item,
			);
		}
	}

	prepend(...nodes: (VirtualNode | string)[]): void {
		const len = nodes.length;
		if (len === 0) return;
		const doc = this._getOwningDocument();
		if (len === 1) {
			const single = nodes[0];
			this.insertBefore(
				typeof single === 'string' ? doc.createTextNode(single) : single,
				this.firstChild,
			);
			return;
		}
		if (doc._activeObserverCount > 0) {
			const payload = nodesToFragment(nodes, doc);
			if (payload) this.insertBefore(payload, this.firstChild);
			return;
		}
		const ref = this.firstChild;
		for (let i = 0; i < len; i++) {
			const item = nodes[i];
			this.insertBefore(
				typeof item === 'string' ? doc.createTextNode(item) : item,
				ref,
			);
		}
	}

	replaceChildren(...nodes: (VirtualNode | string)[]): void {
		const len = nodes.length;
		if (len === 0) {
			this._removeAllChildren();
			return;
		}
		const doc = this._getOwningDocument();
		const isDoc = this.nodeType === NODE_TYPE.DOCUMENT_NODE;
		if (!isDoc && doc._activeObserverCount === 0) {
			let canDirect = true;
			for (let i = 0; i < len; i++) {
				const item = nodes[i];
				if (typeof item === 'string') continue;
				if (item.nodeType === 11 || item === this) {
					canDirect = false;
					break;
				}
				if (item.firstChild !== null) {
					for (
						let cur: VirtualNode | null = this._parentNode;
						cur;
						cur = cur._parentNode
					) {
						if (cur === item) {
							canDirect = false;
							break;
						}
					}
					if (!canDirect) break;
				}
			}
			if (canDirect) {
				this._removeAllChildren();
				for (let i = 0; i < len; i++) {
					const item = nodes[i];
					this.appendChild(
						typeof item === 'string' ? doc.createTextNode(item) : item,
					);
				}
				return;
			}
		}
		// Pre-validate hierarchy constraints before detaching existing children or building a fragment.
		let docElCount = 0;
		let docTypeCount = 0;
		const validateItem = (node: VirtualNode): void => {
			if (node === this) {
				throw createDOMException(
					"Failed to execute 'replaceChildren' on 'Node': The new child element contains the parent.",
					'HierarchyRequestError',
				);
			}
			for (
				let cur: VirtualNode | null = this._parentNode;
				cur;
				cur = cur._parentNode
			) {
				if (cur === node) {
					throw createDOMException(
						"Failed to execute 'replaceChildren' on 'Node': The new child element contains the parent.",
						'HierarchyRequestError',
					);
				}
			}
			if (isDoc) {
				if (node.nodeType === NODE_TYPE.ELEMENT_NODE) {
					docElCount++;
					if (docElCount > 1) {
						throw createDOMException(
							"Failed to execute 'replaceChildren' on 'Document': Only one element on document allowed.",
							'HierarchyRequestError',
						);
					}
				} else if (node.nodeType === NODE_TYPE.TEXT_NODE) {
					throw createDOMException(
						"Failed to execute 'replaceChildren' on 'Document': Nodes of type '#text' may not be inserted inside nodes of type '#document'.",
						'HierarchyRequestError',
					);
				} else if (node.nodeType === 10) {
					docTypeCount++;
					if (docTypeCount > 1) {
						throw createDOMException(
							"Failed to execute 'replaceChildren' on 'Document': Only one doctype on document allowed.",
							'HierarchyRequestError',
						);
					}
				} else if (node.nodeType === NODE_TYPE.DOCUMENT_NODE) {
					throw createDOMException(
						"Failed to execute 'replaceChildren' on 'Document': Nodes of type '#document' may not be inserted inside nodes of type '#document'.",
						'HierarchyRequestError',
					);
				}
			} else if (node.nodeType === NODE_TYPE.DOCUMENT_NODE) {
				throw createDOMException(
					"Failed to execute 'replaceChildren' on 'Element': Nodes of type '#document' may not be inserted inside nodes of type.",
					'HierarchyRequestError',
				);
			}
		};
		for (let i = 0; i < len; i++) {
			const item = nodes[i];
			if (typeof item === 'string') {
				if (isDoc) {
					throw createDOMException(
						"Failed to execute 'replaceChildren' on 'Document': Nodes of type '#text' may not be inserted inside nodes of type '#document'.",
						'HierarchyRequestError',
					);
				}
				continue;
			}
			if (item.nodeType === NODE_TYPE.DOCUMENT_FRAGMENT_NODE) {
				const fragKids = item._childNodes;
				for (let j = 0; j < fragKids.length; j++) {
					validateItem(fragKids[j]);
				}
			} else {
				validateItem(item);
			}
		}
		const payload = nodesToFragment(nodes, doc);
		this._removeAllChildren();
		if (payload) this.appendChild(payload);
	}

	before(...nodes: (VirtualNode | string)[]): void {
		const parent = this._parentNode;
		const len = nodes.length;
		if (!parent || len === 0) return;
		const doc = this._getOwningDocument();
		if (len === 1) {
			const single = nodes[0];
			const payload =
				typeof single === 'string' ? doc.createTextNode(single) : single;
			const viablePrev =
				this._prevSibling === payload
					? this._prevSibling._prevSibling
					: this._prevSibling;
			const ref = viablePrev ? viablePrev._nextSibling : parent.firstChild;
			parent.insertBefore(payload, ref);
			return;
		}
		if (doc._activeObserverCount === 0) {
			let selfInNodes = false;
			for (let i = 0; i < len; i++) {
				if (nodes[i] === this) {
					selfInNodes = true;
					break;
				}
			}
			if (!selfInNodes) {
				let prevExcluded = false;
				const prev = this._prevSibling;
				if (prev) {
					for (let i = 0; i < len; i++) {
						if (nodes[i] === prev) {
							prevExcluded = true;
							break;
						}
					}
				}
				if (!prevExcluded) {
					for (let i = 0; i < len; i++) {
						const item = nodes[i];
						parent.insertBefore(
							typeof item === 'string' ? doc.createTextNode(item) : item,
							this,
						);
					}
					return;
				}
			}
		}
		let excluded: Set<VirtualNode> | null = null;
		for (let i = 0; i < len; i++) {
			const n = nodes[i];
			if (n instanceof VirtualNode) {
				if (excluded === null) excluded = new Set<VirtualNode>();
				excluded.add(n);
			}
		}
		let viablePrev: VirtualNode | null = this._prevSibling;
		if (excluded !== null) {
			while (viablePrev && excluded.has(viablePrev)) {
				viablePrev = viablePrev._prevSibling;
			}
		}
		const payload = nodesToFragment(nodes, doc);
		if (!payload) return;
		const ref = viablePrev ? viablePrev._nextSibling : parent.firstChild;
		parent.insertBefore(payload, ref);
	}

	after(...nodes: (VirtualNode | string)[]): void {
		const parent = this._parentNode;
		const len = nodes.length;
		if (!parent || len === 0) return;
		const doc = this._getOwningDocument();
		if (len === 1) {
			const single = nodes[0];
			const payload =
				typeof single === 'string' ? doc.createTextNode(single) : single;
			const viableNext =
				this._nextSibling === payload
					? this._nextSibling._nextSibling
					: this._nextSibling;
			parent.insertBefore(payload, viableNext);
			return;
		}
		if (doc._activeObserverCount === 0) {
			const next = this._nextSibling;
			let nextExcluded = false;
			if (next) {
				for (let i = 0; i < len; i++) {
					if (nodes[i] === next) {
						nextExcluded = true;
						break;
					}
				}
			}
			if (!nextExcluded) {
				for (let i = 0; i < len; i++) {
					const item = nodes[i];
					parent.insertBefore(
						typeof item === 'string' ? doc.createTextNode(item) : item,
						next,
					);
				}
				return;
			}
		}
		let excluded: Set<VirtualNode> | null = null;
		for (let i = 0; i < len; i++) {
			const n = nodes[i];
			if (n instanceof VirtualNode) {
				if (excluded === null) excluded = new Set<VirtualNode>();
				excluded.add(n);
			}
		}
		let viableNext: VirtualNode | null = this._nextSibling;
		if (excluded !== null) {
			while (viableNext && excluded.has(viableNext)) {
				viableNext = viableNext._nextSibling;
			}
		}
		const payload = nodesToFragment(nodes, doc);
		if (!payload) return;
		parent.insertBefore(payload, viableNext);
	}

	replaceWith(...nodes: (VirtualNode | string)[]): void {
		const parent = this._parentNode;
		if (!parent) return;
		const len = nodes.length;
		if (len === 0) {
			parent.removeChild(this);
			return;
		}
		const doc = this._getOwningDocument();
		if (len === 1) {
			const single = nodes[0];
			if (single === this) return;
			const payload =
				typeof single === 'string' ? doc.createTextNode(single) : single;
			parent.replaceChild(payload, this);
			return;
		}
		if (doc._activeObserverCount === 0) {
			let selfInNodes = false;
			for (let i = 0; i < len; i++) {
				if (nodes[i] === this) {
					selfInNodes = true;
					break;
				}
			}
			if (!selfInNodes) {
				for (let i = 0; i < len; i++) {
					const item = nodes[i];
					parent._insertBeforeInternal(
						typeof item === 'string' ? doc.createTextNode(item) : item,
						this,
						this,
					);
				}
				parent.removeChild(this);
				return;
			}
		}
		let excluded: Set<VirtualNode> | null = null;
		for (let i = 0; i < len; i++) {
			const n = nodes[i];
			if (n instanceof VirtualNode) {
				if (excluded === null) excluded = new Set<VirtualNode>();
				excluded.add(n);
			}
		}
		let viableNext: VirtualNode | null = this._nextSibling;
		if (excluded !== null) {
			while (viableNext && excluded.has(viableNext)) {
				viableNext = viableNext._nextSibling;
			}
		}
		const payload = nodesToFragment(nodes, doc);
		if (this._parentNode === parent) {
			if (payload) {
				parent.replaceChild(payload, this);
			} else {
				parent.removeChild(this);
			}
		} else if (payload) {
			parent.insertBefore(payload, viableNext);
		}
	}

	remove(): void {
		if (this._parentNode) {
			this._parentNode.removeChild(this);
		}
	}
}

function charDataSubstring(
	data: string,
	offset: number,
	count: number,
): string {
	const off = offset >>> 0;
	const cnt = count >>> 0;
	if (off > data.length) {
		throw createDOMException(
			`The offset ${off} is greater than the node's length (${data.length}).`,
			'IndexSizeError',
		);
	}
	return data.slice(off, off + cnt);
}

function charDataReplace(
	cur: string,
	offset: number,
	count: number,
	data: string,
): string {
	const off = offset >>> 0;
	const cnt = count >>> 0;
	if (off > cur.length) {
		throw createDOMException(
			`The offset ${off} is greater than the node's length (${cur.length}).`,
			'IndexSizeError',
		);
	}
	return cur.slice(0, off) + String(data) + cur.slice(off + cnt);
}

export class VirtualText extends VirtualNode {
	readonly nodeType = NODE_TYPE.TEXT_NODE;
	readonly nodeName = '#text';
	private _data: string;

	constructor(ownerDocument: VirtualDocument, nodeId: number, data: string) {
		super(ownerDocument, nodeId);
		this._data = data;
	}

	get data(): string {
		return this._data;
	}

	get length(): number {
		return this._data.length;
	}

	substringData(offset: number, count: number): string {
		return charDataSubstring(this._data, offset, count);
	}

	appendData(data: string): void {
		this.data = this._data + String(data);
	}

	insertData(offset: number, data: string): void {
		this.replaceData(offset, 0, data);
	}

	deleteData(offset: number, count: number): void {
		this.replaceData(offset, count, '');
	}

	replaceData(offset: number, count: number, data: string): void {
		this.data = charDataReplace(this._data, offset, count, data);
	}

	get nodeValue(): string {
		return this._data;
	}

	set nodeValue(value: string | null) {
		this.data = value === null || value === undefined ? '' : String(value);
	}

	set data(value: string) {
		const next = value === null || value === undefined ? '' : String(value);
		const old = this._data;
		if (next === old) {
			if (this._ownerDocument && this._ownerDocument._activeObserverCount > 0) {
				notifyObservers(this, {
					type: 'characterData',
					target: this,
					addedNodes: [],
					removedNodes: [],
					previousSibling: null,
					nextSibling: null,
					attributeName: null,
					attributeNamespace: null,
					oldValue: old,
				});
			}
			return;
		}
		this._data = next;
		this._ownerDocument?._emitMutation({
			kind: 'setText',
			nodeId: this.nodeId,
			data: next,
		});
		if (this._ownerDocument && this._ownerDocument._activeObserverCount > 0) {
			notifyObservers(this, {
				type: 'characterData',
				target: this,
				addedNodes: [],
				removedNodes: [],
				previousSibling: null,
				nextSibling: null,
				attributeName: null,
				oldValue: old,
			});
		}
		if (
			this._parentNode instanceof VirtualElement &&
			this._parentNode.localName === 'title' &&
			this._parentNode.isConnected
		) {
			this._ownerDocument?._notifyTitleMaybeChanged();
		}
	}

	get assignedSlot(): VirtualElement | null {
		const parent = this._parentNode;
		if (!(parent instanceof VirtualElement)) return null;
		const sr = parent._vdomShadowRoot;
		if (!sr || sr.mode !== 'open') return null;
		return findAssignedSlotForSlottable(sr, this);
	}

	get previousElementSibling(): VirtualElement | null {
		let cur = this._prevSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._prevSibling;
		}
		return null;
	}

	get nextElementSibling(): VirtualElement | null {
		let cur = this._nextSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._nextSibling;
		}
		return null;
	}

	/** @internal */
	override _getTextContent(): string {
		return this._data;
	}

	/** @internal */
	override _setTextContent(value: string): void {
		this.data = value;
	}

	get wholeText(): string {
		let prev = this._prevSibling;
		let before = '';
		while (prev !== null && prev.nodeType === NODE_TYPE.TEXT_NODE) {
			before = (prev as VirtualText)._data + before;
			prev = prev._prevSibling;
		}
		let out = before + this._data;
		let next = this._nextSibling;
		while (next !== null && next.nodeType === NODE_TYPE.TEXT_NODE) {
			out += (next as VirtualText)._data;
			next = next._nextSibling;
		}
		return out;
	}

	splitText(offset: number): VirtualText {
		const idx = offset >>> 0;
		const len = this._data.length;
		if (idx > len) {
			throw createDOMException(
				`Failed to execute 'splitText' on 'Text': The offset ${idx} is larger than the Text node's length.`,
				'IndexSizeError',
			);
		}
		const newData = this._data.slice(idx);
		const newNode = this._getOwningDocument()!.createTextNode(newData);
		if (this._parentNode) {
			this._parentNode.insertBefore(newNode, this.nextSibling);
		}
		this.data = this._data.slice(0, idx);
		return newNode;
	}

	cloneNode(): VirtualText {
		return this._getOwningDocument()!.createTextNode(this._data);
	}
}

export class VirtualComment extends VirtualNode {
	readonly nodeType = NODE_TYPE.COMMENT_NODE;
	readonly nodeName = '#comment';
	private _data: string;

	constructor(ownerDocument: VirtualDocument, nodeId: number, data: string) {
		super(ownerDocument, nodeId);
		this._data = data;
	}

	get data(): string {
		return this._data;
	}

	get length(): number {
		return this._data.length;
	}

	substringData(offset: number, count: number): string {
		return charDataSubstring(this._data, offset, count);
	}

	appendData(data: string): void {
		this.data = this._data + String(data);
	}

	insertData(offset: number, data: string): void {
		this.replaceData(offset, 0, data);
	}

	deleteData(offset: number, count: number): void {
		this.replaceData(offset, count, '');
	}

	replaceData(offset: number, count: number, data: string): void {
		this.data = charDataReplace(this._data, offset, count, data);
	}

	get nodeValue(): string {
		return this._data;
	}

	set nodeValue(value: string | null) {
		this.data = value === null || value === undefined ? '' : String(value);
	}

	set data(value: string) {
		const next = value === null || value === undefined ? '' : String(value);
		const old = this._data;
		if (next === old) {
			if (this._ownerDocument && this._ownerDocument._activeObserverCount > 0) {
				notifyObservers(this, {
					type: 'characterData',
					target: this,
					addedNodes: [],
					removedNodes: [],
					previousSibling: null,
					nextSibling: null,
					attributeName: null,
					attributeNamespace: null,
					oldValue: old,
				});
			}
			return;
		}
		this._data = next;
		if (this._ownerDocument && this._ownerDocument._activeObserverCount > 0) {
			notifyObservers(this, {
				type: 'characterData',
				target: this,
				addedNodes: [],
				removedNodes: [],
				previousSibling: null,
				nextSibling: null,
				attributeName: null,
				oldValue: old,
			});
		}
	}

	get previousElementSibling(): VirtualElement | null {
		let cur = this._prevSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._prevSibling;
		}
		return null;
	}

	get nextElementSibling(): VirtualElement | null {
		let cur = this._nextSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._nextSibling;
		}
		return null;
	}

	/** @internal */
	override _getTextContent(): string {
		return this._data;
	}

	/** @internal */
	override _setTextContent(value: string): void {
		this.data = value;
	}

	cloneNode(): VirtualComment {
		return this._getOwningDocument()!.createComment(this._data);
	}
}

export class VirtualProcessingInstruction extends VirtualNode {
	readonly nodeType = 7;
	readonly target: string;
	readonly nodeName: string;
	data: string;

	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		target: string,
		data: string,
	) {
		super(ownerDocument, nodeId);
		this.target = target;
		this.nodeName = target;
		this.data = data;
	}

	get nodeValue(): string {
		return this.data;
	}

	set nodeValue(value: string) {
		this.data = String(value ?? '');
	}

	override _getTextContent(): string {
		return this.data;
	}

	override _setTextContent(value: string): void {
		this.data = String(value ?? '');
	}

	override cloneNode(): VirtualProcessingInstruction {
		return this._getOwningDocument()!.createProcessingInstruction(
			this.target,
			this.data,
		);
	}
}

export class VirtualCDATASection extends VirtualNode {
	readonly nodeType = 4;
	readonly nodeName = '#cdata-section';
	data: string;

	constructor(ownerDocument: VirtualDocument, nodeId: number, data: string) {
		super(ownerDocument, nodeId);
		this.data = data;
	}

	get nodeValue(): string {
		return this.data;
	}

	set nodeValue(value: string) {
		this.data = String(value ?? '');
	}

	get length(): number {
		return this.data.length;
	}

	override _getTextContent(): string {
		return this.data;
	}

	override _setTextContent(value: string): void {
		this.data = String(value ?? '');
	}

	override cloneNode(): VirtualCDATASection {
		return this._getOwningDocument()!.createCDATASection(this.data);
	}
}

export class VirtualDocumentFragment extends VirtualNode {
	readonly nodeType = NODE_TYPE.DOCUMENT_FRAGMENT_NODE;
	readonly nodeName = '#document-fragment';
	/** @internal Back-link to owning <template> element for host-including ancestor checks. */
	_templateHost?: VirtualNode | null;
	private _idCache: Map<string, VirtualElement> | null = null;
	private _idCacheVer = -1;

	constructor(ownerDocument: VirtualDocument, nodeId: number) {
		super(ownerDocument, nodeId);
		documentFragmentInstances.add(this);
	}

	override get textContent(): string {
		return this._getTextContent();
	}

	override set textContent(value: string) {
		this._setTextContent(value === null || value === undefined ? '' : value);
	}

	/** @internal */
	override _getTextContent(): string {
		return collectText(this);
	}

	/** @internal */
	override _setTextContent(value: string): void {
		replaceWithText(this, value);
	}

	private _childrenCache: VirtualElement[] | null = null;
	private _childrenCacheVer = -1;

	private _getChildrenCached(): VirtualElement[] {
		if (
			this._childrenCache !== null &&
			this._childrenCacheVer === this._childListVer
		) {
			return this._childrenCache;
		}
		const kids = this._childNodes;
		const out: VirtualElement[] = [];
		for (let i = 0; i < kids.length; i++) {
			const child = kids[i];
			if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
				out.push(child as VirtualElement);
			}
		}
		this._childrenCache = out;
		this._childrenCacheVer = this._childListVer;
		return out;
	}

	get children(): VirtualElement[] {
		return this._getChildrenCached();
	}

	get childElementCount(): number {
		return this._getChildrenCached().length;
	}

	get firstElementChild(): VirtualElement | null {
		for (const child of this._childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get lastElementChild(): VirtualElement | null {
		for (let i = this._childNodes.length - 1; i >= 0; i--) {
			const child = this._childNodes[i];
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	getElementById(id: string): VirtualElement | null {
		if (!id) return null;
		const doc = this._ownerDocument;
		const ver = doc ? doc._fragmentIdCacheVer : -1;
		let cache = this._idCache;
		if (!cache || ver < 0 || this._idCacheVer !== ver) {
			cache = new Map();
			const useScratch = !queryScratchInUse;
			const stack = useScratch ? queryScratchStack : [];
			if (useScratch) queryScratchInUse = true;
			try {
				const rootKids = this._childNodes;
				for (let i = rootKids.length - 1; i >= 0; i--) {
					const c = rootKids[i];
					if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
						stack.push(c as VirtualElement);
					}
				}
				while (stack.length > 0) {
					const el = stack.pop()!;
					const rawAttrs = (
						el as unknown as { attrs: Map<string, string> | null }
					).attrs;
					if (rawAttrs !== null) {
						const elId = rawAttrs.get('id');
						if (elId && !cache.has(elId)) cache.set(elId, el);
					}
					const kids = el._childNodes;
					for (let i = kids.length - 1; i >= 0; i--) {
						const c = kids[i];
						if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
							stack.push(c as VirtualElement);
						}
					}
				}
			} finally {
				if (useScratch) {
					stack.length = 0;
					queryScratchInUse = false;
				}
			}
			if (ver >= 0) {
				this._idCache = cache;
				this._idCacheVer = ver;
			}
		}
		return cache.get(id) ?? null;
	}

	cloneNode(deep = false): VirtualDocumentFragment {
		const ownerDoc = this._getOwningDocument()!;
		if (!deep) {
			return ownerDoc._withDeferredUpgrades(() =>
				this._cloneNodeInternal(false),
			);
		}
		return ownerDoc._withDeferredUpgrades(() => this._cloneNodeInternal(true));
	}

	override _cloneNodeInternal(deep = false): VirtualDocumentFragment {
		const ownerDoc = this._getOwningDocument()!;
		const frag = ownerDoc.createDocumentFragment();
		if (deep) {
			const kids = this._childNodes;
			const prevSkip = ownerDoc._skipDetachedRegister;
			ownerDoc._skipDetachedRegister = true;
			try {
				for (let i = 0; i < kids.length; i++) {
					frag._insertBeforeInternal(kids[i]._cloneNodeInternal(true), null);
				}
			} finally {
				ownerDoc._skipDetachedRegister = prevSkip;
			}
		}
		return frag;
	}
}

function isObservableArrayMutator(prop: string): boolean {
	return (
		prop === 'push' ||
		prop === 'pop' ||
		prop === 'splice' ||
		prop === 'unshift' ||
		prop === 'shift' ||
		prop === 'reverse' ||
		prop === 'sort' ||
		prop === 'fill' ||
		prop === 'copyWithin'
	);
}

function isArrayIndexKey(prop: string | symbol): boolean {
	if (typeof prop !== 'string') return false;
	const n = Number(prop);
	return Number.isInteger(n) && n >= 0 && n < 0xffffffff && String(n) === prop;
}

export class VirtualShadowRoot extends VirtualDocumentFragment {
	readonly mode: 'open' | 'closed';
	readonly host: VirtualElement;
	readonly delegatesFocus: boolean;
	readonly slotAssignment: 'named' | 'manual';
	readonly clonable: boolean;
	readonly serializable: boolean;
	/** @internal */
	_declarative: boolean;
	private _adoptedStyleSheetsRaw: unknown[] = [];
	private _adoptedStyleSheets: unknown[];

	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		host: VirtualElement,
		init: VirtualShadowRootInit,
	) {
		super(ownerDocument, nodeId);
		shadowRootInstances.add(this);
		this.host = host;
		this.mode = init.mode;
		this.delegatesFocus = Boolean(init.delegatesFocus);
		const slotAssignment = init.slotAssignment;
		this.slotAssignment = slotAssignment === 'manual' ? 'manual' : 'named';
		this.clonable = Boolean(init.clonable);
		this.serializable = Boolean(init.serializable);
		this._declarative = Boolean(init._declarative);
		let suppress = 0;
		const notify = () => {
			this._ownerDocument?._notifyShadowAdoptedStyleSheetsChange(this);
		};
		this._adoptedStyleSheets = new Proxy(this._adoptedStyleSheetsRaw, {
			get(target, prop, receiver) {
				if (typeof prop === 'string' && isObservableArrayMutator(prop)) {
					const fn = (
						target as unknown as Record<string, (...args: unknown[]) => unknown>
					)[prop];
					return (...args: unknown[]) => {
						const prevLen = target.length;
						suppress++;
						let res: unknown;
						try {
							res = fn.apply(target, args);
						} finally {
							suppress--;
						}
						if (suppress === 0) {
							if (
								(prop === 'push' || prop === 'unshift') &&
								args.length === 0
							) {
								return res;
							}
							if ((prop === 'pop' || prop === 'shift') && prevLen === 0) {
								return res;
							}
							notify();
						}
						return res;
					};
				}
				return Reflect.get(target, prop, receiver);
			},
			set(target, prop, value, receiver) {
				if (prop === 'length') {
					const prevLen = target.length;
					const ok = Reflect.set(target, prop, value, receiver);
					if (ok && suppress === 0 && target.length !== prevLen) {
						notify();
					}
					return ok;
				}
				if (isArrayIndexKey(prop)) {
					const had = Object.prototype.hasOwnProperty.call(target, prop);
					const prev = target[Number(prop)];
					const ok = Reflect.set(target, prop, value, receiver);
					if (ok && suppress === 0 && (!had || !Object.is(prev, value))) {
						notify();
					}
					return ok;
				}
				return Reflect.set(target, prop, value, receiver);
			},
			deleteProperty(target, prop) {
				const had =
					isArrayIndexKey(prop) &&
					Object.prototype.hasOwnProperty.call(target, prop);
				const ok = Reflect.deleteProperty(target, prop);
				if (ok && suppress === 0 && had) {
					notify();
				}
				return ok;
			},
		});
	}

	get adoptedStyleSheets(): unknown[] {
		return this._adoptedStyleSheets;
	}

	set adoptedStyleSheets(value: Iterable<unknown>) {
		const next = Array.isArray(value)
			? [...value]
			: value &&
				  typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
				? Array.from(value as Iterable<unknown>)
				: [];
		this._adoptedStyleSheetsRaw.length = 0;
		for (let i = 0; i < next.length; i++) {
			this._adoptedStyleSheetsRaw.push(next[i]);
		}
		this._ownerDocument?._notifyShadowAdoptedStyleSheetsChange(this);
	}

	get fullscreenElement(): VirtualElement | null {
		const fs = this._ownerDocument?._fullscreenElement ?? null;
		return fs && this.contains(fs) ? fs : null;
	}

	get pointerLockElement(): VirtualElement | null {
		const pl = this._ownerDocument?._pointerLockElement ?? null;
		return pl && this.contains(pl) ? pl : null;
	}

	get pictureInPictureElement(): VirtualElement | null {
		return null;
	}

	get styleSheets(): unknown[] {
		return [];
	}

	get activeElement(): VirtualElement | null {
		const active = this._ownerDocument?._vdomActiveElement ?? null;
		if (!active) return null;
		// Walk shadow roots upward so nested shadow hosts return their host child here.
		let cur: VirtualElement | null = active;
		while (cur) {
			const sr = getContainingShadowRoot(cur);
			if (!sr) return null;
			if (sr === this) return cur;
			cur = sr.host;
		}
		return null;
	}

	get innerHTML(): string {
		return serializeChildren(this);
	}

	getHTML(options?: VirtualGetHTMLOptions): string {
		return serializeGetHTMLChildren(this, options);
	}

	set innerHTML(html: string) {
		const str = html === null ? '' : String(html);
		if (str === '') {
			this._removeAllChildren();
			return;
		}
		if (!str.includes('<') && !str.includes('&') && !str.includes('\r')) {
			this._setTextContent(str);
			return;
		}
		this._removeAllChildren();
		const fragment = parseHTMLFragment(str, this._ownerDocument!);
		this.appendChild(fragment);
	}

	setHTMLUnsafe(html: string): void {
		this._removeAllChildren();
		const fragment = parseHTMLFragment(html, this._ownerDocument!);
		this.appendChild(fragment);
	}

	elementsFromPoint(x: number, y: number): VirtualElement[] {
		const doc = this._ownerDocument;
		if (!doc || !Number.isFinite(x) || !Number.isFinite(y)) return [];
		return hitTestSubtreeElements(this, x, y);
	}

	elementFromPoint(x: number, y: number): VirtualElement | null {
		const hits = this.elementsFromPoint(x, y);
		return hits.length > 0 ? hits[0] : null;
	}
}

function hasClassWhitespace(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) return true;
	}
	return false;
}

export class VirtualTokenList implements Iterable<string> {
	[index: number]: string;

	constructor(private readonly element: VirtualElement) {
		// Wrap in a Proxy so indexed access (`el.classList[0]`) matches DOMTokenList.
		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					const tokens = target.getTokens();
					return idx < tokens.length ? tokens[idx] : undefined;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					return idx < target.getTokens().length;
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const keys = Reflect.ownKeys(target);
				const len = target.getTokens().length;
				for (let i = 0; i < len; i++) {
					const k = String(i);
					if (!keys.includes(k)) keys.push(k);
				}
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					const tokens = target.getTokens();
					if (idx < tokens.length) {
						return {
							value: tokens[idx],
							writable: false,
							enumerable: true,
							configurable: true,
						};
					}
					return undefined;
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	private getTokens(): string[] {
		const raw = this.element.getAttribute('class');
		if (!raw) return [];
		const len = raw.length;
		const out: string[] = [];
		let i = 0;
		while (i < len) {
			let c = raw.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
				i++;
				continue;
			}
			const start = i++;
			while (i < len) {
				c = raw.charCodeAt(i);
				if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) break;
				i++;
			}
			const tok = raw.slice(start, i);
			if (out.length === 0 || !out.includes(tok)) out.push(tok);
		}
		return out;
	}

	private setTokens(tokens: string[]): void {
		const len = tokens.length;
		if (len === 0) {
			if (this.element.hasAttribute('class')) {
				this.element.setAttribute('class', '');
			}
		} else {
			this.element.setAttribute('class', joinSpace(tokens));
		}
	}

	get length(): number {
		return this.getTokens().length;
	}

	get value(): string {
		return this.element.getAttribute('class') ?? '';
	}

	set value(v: string) {
		this.element.setAttribute('class', v);
	}

	item(index: number): string | null {
		const tokens = this.getTokens();
		return index >= 0 && index < tokens.length ? tokens[index] : null;
	}

	private hasRawToken(raw: string, str: string): boolean {
		if (!raw.includes(str)) return false;
		if (raw === str) return true;
		const tLen = str.length;
		const len = raw.length;
		let pos = 0;
		while ((pos = raw.indexOf(str, pos)) !== -1) {
			const before = pos === 0 ? 32 : raw.charCodeAt(pos - 1);
			const end = pos + tLen;
			const after = end === len ? 32 : raw.charCodeAt(end);
			if (
				(before === 32 ||
					before === 9 ||
					before === 10 ||
					before === 12 ||
					before === 13) &&
				(after === 32 ||
					after === 9 ||
					after === 10 ||
					after === 12 ||
					after === 13)
			) {
				return true;
			}
			pos += 1;
		}
		return false;
	}

	contains(token: string): boolean {
		const raw = this.element._getClassAttr();
		if (!raw) return false;
		const str = typeof token === 'string' ? token : String(token);
		if (raw === str) return !hasClassWhitespace(str);
		if (!str || !raw.includes(str) || hasClassWhitespace(str)) return false;
		return this.hasRawToken(raw, str);
	}

	private validateToken(token: string, method: string): void {
		if (token === '') {
			throw createDOMException(
				`Failed to execute '${method}' on 'DOMTokenList': The token provided must not be empty.`,
				'SyntaxError',
			);
		}
		if (hasClassWhitespace(token)) {
			throw createDOMException(
				`Failed to execute '${method}' on 'DOMTokenList': The token provided ('${token}') contains HTML space characters, which are not valid in tokens.`,
				'InvalidCharacterError',
			);
		}
	}

	private removeSingleValidated(target: string, raw: string): void {
		if (raw === target) {
			this.element.setAttribute('class', '');
			return;
		}
		const len = raw.length;
		const tLen = target.length;
		let out = '';
		let i = 0;
		while (i < len) {
			let c = raw.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
				i++;
				continue;
			}
			const start = i++;
			while (i < len) {
				c = raw.charCodeAt(i);
				if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) break;
				i++;
			}
			if (i - start === tLen && raw.startsWith(target, start)) continue;
			const tok = raw.slice(start, i);
			if (out === '') {
				out = tok;
			} else if (out !== tok) {
				const oLen = out.length;
				const tokLen = i - start;
				let dup = false;
				let pos = 0;
				while ((pos = out.indexOf(tok, pos)) !== -1) {
					const tEnd = pos + tokLen;
					if (
						(pos === 0 || out.charCodeAt(pos - 1) === 32) &&
						(tEnd === oLen || out.charCodeAt(tEnd) === 32)
					) {
						dup = true;
						break;
					}
					pos += 1;
				}
				if (!dup) out += ` ${tok}`;
			}
		}
		if (out === '') {
			this.element.setAttribute('class', '');
		} else {
			this.element.setAttribute('class', out);
		}
	}

	add(...tokens: string[]): void {
		if (tokens.length === 0) return;
		if (tokens.length === 1) {
			const t0 = tokens[0];
			const str = typeof t0 === 'string' ? t0 : String(t0);
			this.validateToken(str, 'add');
			const raw = this.element._getClassAttr();
			if (!raw) {
				this.element.setAttribute('class', str);
				return;
			}
			if (raw === str || this.hasRawToken(raw, str)) return;
			this.element.setAttribute('class', `${raw} ${str}`);
			return;
		}
		const current = this.getTokens();
		let changed = false;
		for (const token of tokens) {
			const str = String(token);
			this.validateToken(str, 'add');
			if (!current.includes(str)) {
				current.push(str);
				changed = true;
			}
		}
		if (changed) this.setTokens(current);
	}

	remove(...tokens: string[]): void {
		if (tokens.length === 0) return;
		if (tokens.length === 1) {
			const t0 = tokens[0];
			const target = typeof t0 === 'string' ? t0 : String(t0);
			this.validateToken(target, 'remove');
			const raw = this.element._getClassAttr();
			if (!raw || (raw !== target && !this.hasRawToken(raw, target))) return;
			this.removeSingleValidated(target, raw);
			return;
		}
		const tokenCount = tokens.length;
		for (let i = 0; i < tokenCount; i++) {
			const rawTok = tokens[i];
			const str = typeof rawTok === 'string' ? rawTok : String(rawTok);
			this.validateToken(str, 'remove');
			if (rawTok !== str) tokens[i] = str;
		}
		const current = this.getTokens();
		const len = current.length;
		if (len === 0) return;
		let w = 0;
		if (tokenCount === 2) {
			const t0 = tokens[0];
			const t1 = tokens[1];
			for (let i = 0; i < len; i++) {
				const cur = current[i];
				if (cur !== t0 && cur !== t1) current[w++] = cur;
			}
		} else {
			for (let i = 0; i < len; i++) {
				const cur = current[i];
				let drop = false;
				for (let j = 0; j < tokenCount; j++) {
					if (cur === tokens[j]) {
						drop = true;
						break;
					}
				}
				if (!drop) current[w++] = cur;
			}
		}
		if (w !== len) {
			current.length = w;
			this.setTokens(current);
		}
	}

	toggle(token: string, force?: boolean): boolean {
		const str = typeof token === 'string' ? token : String(token);
		this.validateToken(str, 'toggle');
		const raw = this.element._getClassAttr();
		const has = raw ? raw === str || this.hasRawToken(raw, str) : false;
		if (force !== undefined) {
			if (force) {
				if (!has) {
					this.element.setAttribute('class', raw ? `${raw} ${str}` : str);
				}
				return true;
			}
			if (has) this.removeSingleValidated(str, raw!);
			return false;
		}
		if (has) {
			this.removeSingleValidated(str, raw!);
			return false;
		}
		this.element.setAttribute('class', raw ? `${raw} ${str}` : str);
		return true;
	}

	replace(oldToken: string, newToken: string): boolean {
		const oldStr = String(oldToken);
		const newStr = String(newToken);
		this.validateToken(oldStr, 'replace');
		this.validateToken(newStr, 'replace');
		const current = this.getTokens();
		const idx = current.indexOf(oldStr);
		if (idx < 0) return false;
		if (oldStr === newStr) return true;
		const existingNew = current.indexOf(newStr);
		if (existingNew >= 0) {
			if (existingNew < idx) {
				current.splice(idx, 1);
			} else {
				current[idx] = newStr;
				current.splice(existingNew, 1);
			}
		} else {
			current[idx] = newStr;
		}
		this.setTokens(current);
		return true;
	}

	toString(): string {
		return this.value;
	}

	entries(): IterableIterator<[number, string]> {
		return this.getTokens().entries();
	}

	keys(): IterableIterator<number> {
		return this.getTokens().keys();
	}

	values(): IterableIterator<string> {
		return this.getTokens().values();
	}

	forEach(
		callback: (value: string, index: number, list: VirtualTokenList) => void,
		thisArg?: unknown,
	): void {
		const tokens = this.getTokens();
		for (let i = 0; i < tokens.length; i++) {
			callback.call(thisArg, tokens[i], i, this);
		}
	}

	[Symbol.iterator](): Iterator<string> {
		return this.getTokens()[Symbol.iterator]();
	}
}

function isWebkitExtraCssStyleProperty(prop: string): boolean {
	switch (prop) {
		case 'box-orient':
		case 'font-smoothing':
		case 'line-clamp':
		case 'overflow-scrolling':
		case 'tap-highlight-color':
		case 'text-fill-color':
		case 'text-stroke':
		case 'text-stroke-color':
		case 'text-stroke-width':
		case 'touch-callout':
		case 'user-drag':
			return true;
		default:
			return false;
	}
}

const SUPPORTED_CSS_STYLE_PROPERTIES = new Set([
	'accent-color',
	'align-content',
	'align-items',
	'align-self',
	'alignment-baseline',
	'all',
	'anchor-name',
	'animation',
	'animation-composition',
	'animation-delay',
	'animation-direction',
	'animation-duration',
	'animation-fill-mode',
	'animation-iteration-count',
	'animation-name',
	'animation-play-state',
	'animation-range',
	'animation-range-end',
	'animation-range-start',
	'animation-timeline',
	'animation-timing-function',
	'appearance',
	'aspect-ratio',
	'backdrop-filter',
	'backface-visibility',
	'background',
	'background-attachment',
	'background-blend-mode',
	'background-clip',
	'background-color',
	'background-image',
	'background-origin',
	'background-position',
	'background-position-x',
	'background-position-y',
	'background-repeat',
	'background-size',
	'baseline-shift',
	'block-size',
	'border',
	'border-block',
	'border-block-color',
	'border-block-end',
	'border-block-end-color',
	'border-block-end-style',
	'border-block-end-width',
	'border-block-start',
	'border-block-start-color',
	'border-block-start-style',
	'border-block-start-width',
	'border-block-style',
	'border-block-width',
	'border-bottom',
	'border-bottom-color',
	'border-bottom-left-radius',
	'border-bottom-right-radius',
	'border-bottom-style',
	'border-bottom-width',
	'border-collapse',
	'border-color',
	'border-end-end-radius',
	'border-end-start-radius',
	'border-image',
	'border-image-outset',
	'border-image-repeat',
	'border-image-slice',
	'border-image-source',
	'border-image-width',
	'border-inline',
	'border-inline-color',
	'border-inline-end',
	'border-inline-end-color',
	'border-inline-end-style',
	'border-inline-end-width',
	'border-inline-start',
	'border-inline-start-color',
	'border-inline-start-style',
	'border-inline-start-width',
	'border-inline-style',
	'border-inline-width',
	'border-left',
	'border-left-color',
	'border-left-style',
	'border-left-width',
	'border-radius',
	'border-right',
	'border-right-color',
	'border-right-style',
	'border-right-width',
	'border-spacing',
	'border-start-end-radius',
	'border-start-start-radius',
	'border-style',
	'border-top',
	'border-top-color',
	'border-top-left-radius',
	'border-top-right-radius',
	'border-top-style',
	'border-top-width',
	'border-width',
	'bottom',
	'box-decoration-break',
	'box-shadow',
	'box-sizing',
	'break-after',
	'break-before',
	'break-inside',
	'caption-side',
	'caret-color',
	'clear',
	'clip',
	'clip-path',
	'clip-rule',
	'color',
	'color-interpolation',
	'color-interpolation-filters',
	'color-scheme',
	'column-count',
	'column-fill',
	'column-gap',
	'column-rule',
	'column-rule-color',
	'column-rule-style',
	'column-rule-width',
	'column-span',
	'column-width',
	'columns',
	'contain',
	'contain-intrinsic-block-size',
	'contain-intrinsic-height',
	'contain-intrinsic-inline-size',
	'contain-intrinsic-size',
	'contain-intrinsic-width',
	'container',
	'container-name',
	'container-type',
	'content',
	'content-visibility',
	'counter-increment',
	'counter-reset',
	'counter-set',
	'cursor',
	'cx',
	'cy',
	'd',
	'direction',
	'display',
	'dominant-baseline',
	'empty-cells',
	'field-sizing',
	'fill',
	'fill-opacity',
	'fill-rule',
	'filter',
	'flex',
	'flex-basis',
	'flex-direction',
	'flex-flow',
	'flex-grow',
	'flex-shrink',
	'flex-wrap',
	'float',
	'flood-color',
	'flood-opacity',
	'font',
	'font-family',
	'font-feature-settings',
	'font-kerning',
	'font-optical-sizing',
	'font-palette',
	'font-size',
	'font-size-adjust',
	'font-stretch',
	'font-style',
	'font-synthesis',
	'font-variant',
	'font-variant-alternates',
	'font-variant-caps',
	'font-variant-east-asian',
	'font-variant-ligatures',
	'font-variant-numeric',
	'font-variation-settings',
	'font-weight',
	'forced-color-adjust',
	'gap',
	'grid',
	'grid-area',
	'grid-auto-columns',
	'grid-auto-flow',
	'grid-auto-rows',
	'grid-column',
	'grid-column-end',
	'grid-column-start',
	'grid-row',
	'grid-row-end',
	'grid-row-start',
	'grid-template',
	'grid-template-areas',
	'grid-template-columns',
	'grid-template-rows',
	'height',
	'hyphenate-character',
	'hyphens',
	'image-orientation',
	'image-rendering',
	'inline-size',
	'inset',
	'inset-block',
	'inset-block-end',
	'inset-block-start',
	'inset-inline',
	'inset-inline-end',
	'inset-inline-start',
	'interpolate-size',
	'isolation',
	'justify-content',
	'justify-items',
	'justify-self',
	'left',
	'letter-spacing',
	'lighting-color',
	'line-break',
	'line-clamp',
	'line-height',
	'list-style',
	'list-style-image',
	'list-style-position',
	'list-style-type',
	'margin',
	'margin-block',
	'margin-block-end',
	'margin-block-start',
	'margin-bottom',
	'margin-inline',
	'margin-inline-end',
	'margin-inline-start',
	'margin-left',
	'margin-right',
	'margin-top',
	'marker',
	'marker-end',
	'marker-mid',
	'marker-start',
	'mask',
	'mask-clip',
	'mask-composite',
	'mask-image',
	'mask-mode',
	'mask-origin',
	'mask-position',
	'mask-repeat',
	'mask-size',
	'mask-type',
	'max-block-size',
	'max-height',
	'max-inline-size',
	'max-width',
	'min-block-size',
	'min-height',
	'min-inline-size',
	'min-width',
	'mix-blend-mode',
	'object-fit',
	'object-position',
	'offset',
	'offset-anchor',
	'offset-distance',
	'offset-path',
	'offset-position',
	'offset-rotate',
	'opacity',
	'order',
	'orphans',
	'outline',
	'outline-color',
	'outline-offset',
	'outline-style',
	'outline-width',
	'overflow',
	'overflow-anchor',
	'overflow-clip-margin',
	'overflow-wrap',
	'overflow-x',
	'overflow-y',
	'overscroll-behavior',
	'overscroll-behavior-block',
	'overscroll-behavior-inline',
	'overscroll-behavior-x',
	'overscroll-behavior-y',
	'padding',
	'padding-block',
	'padding-block-end',
	'padding-block-start',
	'padding-bottom',
	'padding-inline',
	'padding-inline-end',
	'padding-inline-start',
	'padding-left',
	'padding-right',
	'padding-top',
	'page',
	'page-break-after',
	'page-break-before',
	'page-break-inside',
	'paint-order',
	'perspective',
	'perspective-origin',
	'place-content',
	'place-items',
	'place-self',
	'pointer-events',
	'position',
	'position-anchor',
	'position-area',
	'position-try',
	'position-try-fallbacks',
	'position-try-order',
	'position-visibility',
	'print-color-adjust',
	'quotes',
	'r',
	'resize',
	'right',
	'rotate',
	'row-gap',
	'rx',
	'ry',
	'scale',
	'scroll-behavior',
	'scroll-margin',
	'scroll-margin-block',
	'scroll-margin-block-end',
	'scroll-margin-block-start',
	'scroll-margin-bottom',
	'scroll-margin-inline',
	'scroll-margin-inline-end',
	'scroll-margin-inline-start',
	'scroll-margin-left',
	'scroll-margin-right',
	'scroll-margin-top',
	'scroll-padding',
	'scroll-padding-block',
	'scroll-padding-block-end',
	'scroll-padding-block-start',
	'scroll-padding-bottom',
	'scroll-padding-inline',
	'scroll-padding-inline-end',
	'scroll-padding-inline-start',
	'scroll-padding-left',
	'scroll-padding-right',
	'scroll-padding-top',
	'scroll-snap-align',
	'scroll-snap-stop',
	'scroll-snap-type',
	'scrollbar-color',
	'scrollbar-gutter',
	'scrollbar-width',
	'shape-image-threshold',
	'shape-margin',
	'shape-outside',
	'shape-rendering',
	'stop-color',
	'stop-opacity',
	'stroke',
	'stroke-dasharray',
	'stroke-dashoffset',
	'stroke-linecap',
	'stroke-linejoin',
	'stroke-miterlimit',
	'stroke-opacity',
	'stroke-width',
	'tab-size',
	'table-layout',
	'text-align',
	'text-align-last',
	'text-anchor',
	'text-combine-upright',
	'text-decoration',
	'text-decoration-color',
	'text-decoration-line',
	'text-decoration-skip-ink',
	'text-decoration-style',
	'text-decoration-thickness',
	'text-emphasis',
	'text-emphasis-color',
	'text-emphasis-position',
	'text-emphasis-style',
	'text-indent',
	'text-orientation',
	'text-overflow',
	'text-rendering',
	'text-shadow',
	'text-transform',
	'text-underline-offset',
	'text-underline-position',
	'text-wrap',
	'top',
	'touch-action',
	'transform',
	'transform-box',
	'transform-origin',
	'transform-style',
	'transition',
	'transition-behavior',
	'transition-delay',
	'transition-duration',
	'transition-property',
	'transition-timing-function',
	'translate',
	'unicode-bidi',
	'user-select',
	'vector-effect',
	'vertical-align',
	'view-transition-class',
	'view-transition-name',
	'visibility',
	'white-space',
	'widows',
	'width',
	'will-change',
	'word-break',
	'word-spacing',
	'word-wrap',
	'writing-mode',
	'x',
	'y',
	'z-index',
	'zoom',
]);

function isCssWs(code: number): boolean {
	return (
		code === 32 ||
		code === 9 ||
		code === 10 ||
		code === 13 ||
		code === 12 ||
		code === 11
	);
}

function readRawStyleProp(lowerRaw: string, prop: string): string {
	let idx = lowerRaw.indexOf(prop);
	if (idx === -1) return '';
	const propLen = prop.length;
	const len = lowerRaw.length;
	while (idx !== -1) {
		let left = idx - 1;
		while (left >= 0 && isCssWs(lowerRaw.charCodeAt(left))) left--;
		if (left >= 0 && lowerRaw.charCodeAt(left) !== 59) {
			idx = lowerRaw.indexOf(prop, idx + 1);
			continue;
		}
		let right = idx + propLen;
		while (right < len && isCssWs(lowerRaw.charCodeAt(right))) right++;
		if (right >= len || lowerRaw.charCodeAt(right) !== 58) {
			idx = lowerRaw.indexOf(prop, idx + 1);
			continue;
		}
		const afterColon = right + 1;
		if (afterColon >= len || lowerRaw.charCodeAt(afterColon) === 59) {
			idx = lowerRaw.indexOf(prop, idx + 1);
			continue;
		}
		let valStart = afterColon;
		while (valStart < len && isCssWs(lowerRaw.charCodeAt(valStart))) valStart++;
		const semi = lowerRaw.indexOf(';', afterColon);
		let end = semi === -1 ? len : semi;
		while (end > valStart && isCssWs(lowerRaw.charCodeAt(end - 1))) end--;
		if (valStart >= end) return '';
		const val = lowerRaw.slice(valStart, end);
		if (val.length >= 10 && val.endsWith('important')) {
			let p = val.length - 10;
			while (p >= 0 && isCssWs(val.charCodeAt(p))) p--;
			if (p >= 0 && val.charCodeAt(p) === 33) {
				while (p > 0 && isCssWs(val.charCodeAt(p - 1))) p--;
				return val.slice(0, p);
			}
		}
		return val;
	}
	return '';
}
function isDisplayNone(raw: string): boolean {
	if (raw === 'none') return true;
	if (raw.length < 4) return false;
	const trimmed = raw.trim();
	return (
		trimmed.length === 4 &&
		(trimmed === 'none' ||
			((trimmed.charCodeAt(0) | 32) === 110 &&
				(trimmed.charCodeAt(1) | 32) === 111 &&
				(trimmed.charCodeAt(2) | 32) === 110 &&
				(trimmed.charCodeAt(3) | 32) === 101))
	);
}

const CAMEL_TO_KEBAB_CACHE_MAX = 1024;
const camelToKebabCache = new Map<string, string>();
const kebabToCamelCache = new Map<string, string>();

function camelToKebab(prop: string): string {
	if (prop.startsWith('--')) return prop;
	if (prop === 'cssFloat') return 'float';
	const cached = camelToKebabCache.get(prop);
	if (cached !== undefined) return cached;
	let result = '';
	let last = 0;
	const len = prop.length;
	for (let i = 0; i < len; i++) {
		const code = prop.charCodeAt(i);
		if (code >= 65 && code <= 90) {
			result += `${prop.slice(last, i)}-${String.fromCharCode(code | 32)}`;
			last = i + 1;
		}
	}
	if (last === 0) {
		result = prop;
	} else if (last < len) {
		result += prop.slice(last);
	}
	if (result.startsWith('webkit-')) {
		result = `-${result}`;
	}
	if (camelToKebabCache.size >= CAMEL_TO_KEBAB_CACHE_MAX) {
		camelToKebabCache.clear();
	}
	camelToKebabCache.set(prop, result);
	return result;
}

export function isKnownCssStyleProperty(prop: string): boolean {
	if (!prop || prop.startsWith('--')) return false;
	if (prop === 'cssFloat' || prop === 'float') return true;
	const first = prop.charCodeAt(0);
	if (first === 45) {
		if (
			prop.startsWith('-moz-') ||
			prop.startsWith('-ms-') ||
			prop.startsWith('-o-')
		) {
			return false;
		}
	} else if (first === 77 || first === 109) {
		if (
			prop.startsWith('Moz') ||
			prop.startsWith('moz') ||
			prop.startsWith('ms') ||
			prop.startsWith('Ms')
		) {
			return false;
		}
	} else if (first === 79 && prop.length > 1) {
		const second = prop.charCodeAt(1);
		if (second >= 65 && second <= 90) return false;
	}
	const kebab = camelToKebab(prop);
	if (SUPPORTED_CSS_STYLE_PROPERTIES.has(kebab)) return true;
	if (kebab.startsWith('-webkit-')) {
		const unprefixed = kebab.slice(8);
		return (
			SUPPORTED_CSS_STYLE_PROPERTIES.has(unprefixed) ||
			isWebkitExtraCssStyleProperty(unprefixed)
		);
	}
	return false;
}

function kebabToCamel(name: string): string {
	if (name.indexOf('-') === -1) return name;
	const cached = kebabToCamelCache.get(name);
	if (cached !== undefined) return cached;
	let result = '';
	let last = 0;
	const len = name.length;
	for (let i = 0; i < len - 1; i++) {
		if (name.charCodeAt(i) === 45) {
			const next = name.charCodeAt(i + 1);
			if (next >= 97 && next <= 122) {
				result += name.slice(last, i) + String.fromCharCode(next & ~32);
				last = i + 2;
				i++;
			}
		}
	}
	if (last === 0) {
		result = name;
	} else if (last < len) {
		result += name.slice(last);
	}
	if (kebabToCamelCache.size >= CAMEL_TO_KEBAB_CACHE_MAX) {
		kebabToCamelCache.clear();
	}
	kebabToCamelCache.set(name, result);
	return result;
}

export interface StylePropertyEntry {
	value: string;
	important: boolean;
}

interface InlineGeometryState {
	width?: number;
	height?: number;
	left?: number;
	top?: number;
	displayNone?: boolean;
	attrWidth?: number;
	attrHeight?: number;
	pendingWidth?: boolean;
	pendingHeight?: boolean;
	pendingLeft?: boolean;
	pendingTop?: boolean;
	pendingAttrWidth?: boolean;
	pendingAttrHeight?: boolean;
	pendingDisplayShow?: boolean;
	lastVisibleGeom?: VirtualGeometryMetrics;
}

function stripCssImportant(val: string): { value: string; important: boolean } {
	const bang = val.lastIndexOf('!');
	if (bang < 0) return { value: val, important: false };
	const after = val.slice(bang + 1).trim();
	if (
		after.length !== 9 ||
		(after !== 'important' &&
			!(
				(after.charCodeAt(0) | 32) === 105 &&
				(after.charCodeAt(1) | 32) === 109 &&
				(after.charCodeAt(2) | 32) === 112 &&
				(after.charCodeAt(3) | 32) === 111 &&
				(after.charCodeAt(4) | 32) === 114 &&
				(after.charCodeAt(5) | 32) === 116 &&
				(after.charCodeAt(6) | 32) === 97 &&
				(after.charCodeAt(7) | 32) === 110 &&
				(after.charCodeAt(8) | 32) === 116
			))
	) {
		return { value: val, important: false };
	}
	return { value: val.slice(0, bang).trim(), important: true };
}

function parseCssLengthPx(
	raw: string | null | undefined,
	nonNegative = false,
): number | undefined {
	if (!raw) return undefined;
	let start = 0;
	let end = raw.length;
	while (start < end) {
		const c = raw.charCodeAt(start);
		if (c === 32 || (c >= 9 && c <= 13)) start++;
		else if (c >= 128)
			return parseCssLengthPx(raw.trim().toLowerCase(), nonNegative);
		else break;
	}
	while (end > start) {
		const c = raw.charCodeAt(end - 1);
		if (c === 32 || (c >= 9 && c <= 13)) end--;
		else if (c >= 128)
			return parseCssLengthPx(raw.trim().toLowerCase(), nonNegative);
		else break;
	}
	if (start >= end) return undefined;
	if (end - start === 1 && raw.charCodeAt(start) === 48) return 0;
	if (
		end - start >= 2 &&
		(raw.charCodeAt(end - 2) | 32) === 112 &&
		(raw.charCodeAt(end - 1) | 32) === 120
	) {
		end -= 2;
		if (end === start) return undefined;
	}
	let i = start;
	if (raw.charCodeAt(start) === 45) {
		i = start + 1;
		if (i === end) return undefined;
	}
	let digits = 0;
	let seenDot = false;
	for (; i < end; i++) {
		const c = raw.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			digits++;
		} else if (c === 46 && !seenDot && digits > 0) {
			seenDot = true;
			digits = 0;
		} else {
			return undefined;
		}
	}
	if (digits === 0) return undefined;
	const num = Number(
		start === 0 && end === raw.length ? raw : raw.slice(start, end),
	);
	if (!Number.isFinite(num)) return undefined;
	return nonNegative ? Math.max(0, num) : num;
}

function parseAttrDimension(
	raw: string | null | undefined,
): number | undefined {
	if (raw === null || raw === undefined) return undefined;
	const trimmed = String(raw).trim();
	if (!trimmed) return undefined;
	const num = Number(trimmed);
	if (!Number.isFinite(num) || num < 0) return undefined;
	return Math.trunc(num);
}

export class VirtualStyleDeclaration {
	/** @internal */
	props = new Map<string, StylePropertyEntry>();
	private syncing = false;
	private cachedCssText: string | null = null;
	private _attrDirty = false;
	private _dirtyObserverNotified = false;

	constructor(private readonly element: VirtualElement) {}

	/** @internal */
	_hasDirtyAttribute(): boolean {
		return this._attrDirty;
	}

	/** @internal */
	_isSyncingQuietObserver(): boolean {
		return this.syncing && this._dirtyObserverNotified;
	}

	/** @internal */
	_flushToAttribute(): void {
		if (!this._attrDirty) return;
		this._attrDirty = false;
		this.syncToAttribute();
	}

	/** @internal */
	_syncFromAttribute(raw: string | null): void {
		if (this.syncing) return;
		this.props.clear();
		this.cachedCssText = null;
		this._attrDirty = false;
		this._dirtyObserverNotified = false;
		if (!raw) {
			this.cachedCssText = '';
			this.element._syncInlineGeometryFromStyleMap(this.props);
			return;
		}
		const parts = splitCssDeclarations(raw);
		for (const part of parts) {
			const colon = part.indexOf(':');
			if (colon < 0) continue;
			const rawName = part.slice(0, colon).trim();
			const name =
				rawName.charCodeAt(0) === 45 && rawName.charCodeAt(1) === 45
					? rawName
					: fastInlineCssProp(rawName);
			let val = part.slice(colon + 1).trim();
			if (!name || !val) continue;
			let important = false;
			if (val.includes('!')) {
				const parsed = stripCssImportant(val);
				important = parsed.important;
				val = parsed.value;
			}
			this.props.set(name, { value: val, important });
		}
		this.element._syncInlineGeometryFromStyleMap(this.props);
	}

	private markAttributeDirty(): void {
		this._attrDirty = true;
		this.element._ownStyleVer++;
		const obsMode = getStyleObserverMode(this.element);
		if (obsMode === 2) {
			this._attrDirty = false;
			this.syncToAttribute();
		} else if (obsMode === 1) {
			this._dirtyObserverNotified = true;
			notifyObservers(this.element, {
				type: 'attributes',
				target: this.element,
				addedNodes: [],
				removedNodes: [],
				previousSibling: null,
				nextSibling: null,
				attributeName: 'style',
				attributeNamespace: null,
				oldValue: null,
			});
		}
	}

	private syncToAttribute(): void {
		this._attrDirty = false;
		this.syncing = true;
		try {
			const text = this.cssText;
			if (!text) {
				this.element.removeAttribute('style');
			} else {
				this.element.setAttribute('style', text);
			}
		} finally {
			this.syncing = false;
			this._dirtyObserverNotified = false;
		}
	}

	get length(): number {
		return this.props.size;
	}

	item(index: number): string {
		let i = 0;
		for (const key of this.props.keys()) {
			if (i === index) return key;
			i++;
		}
		return '';
	}

	get cssText(): string {
		if (this.cachedCssText !== null) return this.cachedCssText;
		const size = this.props.size;
		if (size === 0) {
			this.cachedCssText = '';
			return '';
		}
		if (size === 1) {
			for (const [k, entry] of this.props) {
				const out = entry.important
					? `${k}: ${entry.value} !important;`
					: `${k}: ${entry.value};`;
				this.cachedCssText = out;
				return out;
			}
		}
		let out = '';
		for (const [k, entry] of this.props) {
			const item = entry.important
				? `${k}: ${entry.value} !important;`
				: `${k}: ${entry.value};`;
			out = out ? `${out} ${item}` : item;
		}
		this.cachedCssText = out;
		return out;
	}

	set cssText(text: string) {
		const next = String(text);
		if (
			!this._attrDirty &&
			getStyleObserverMode(this.element) === 0 &&
			((this.cachedCssText !== null && next === this.cachedCssText) ||
				(next !== '' && this.element.getAttribute('style') === next))
		) {
			return;
		}
		this._syncFromAttribute(next);
		this.syncToAttribute();
	}

	setProperty(name: string, value: string, priority = ''): void {
		const prop =
			name.charCodeAt(0) === 45 && name.charCodeAt(1) === 45
				? name
				: fastInlineCssProp(name);
		const prio =
			priority === '' || priority === 'important'
				? priority
				: String(priority).toLowerCase();
		if (prio !== '' && prio !== 'important') {
			return;
		}
		const trimmed = String(value).trim();
		if (!trimmed) {
			this.removeProperty(prop);
			return;
		}
		// CSSOM setProperty ignores values containing !important; only the proxy
		// setter strips it before calling setProperty.
		if (trimmed.includes('!') && stripCssImportant(trimmed).important) {
			return;
		}
		const val = trimmed;
		const important = prio === 'important';
		const prev = this.props.get(prop);
		if (prev !== undefined) {
			if (!important && prev.important) {
				return;
			}
			if (prev.value === val && prev.important === important) {
				return;
			}
			prev.value = val;
			prev.important = important;
		} else {
			this.props.set(prop, { value: val, important });
		}
		this.cachedCssText = null;
		this.element._onInlineStylePropChange(prop, val);
		this.element.ownerDocument?._emitMutation({
			kind: 'setStyle',
			nodeId: this.element.nodeId,
			name: prop,
			value: important ? `${val} !important` : val,
		});
		this.markAttributeDirty();
	}

	getPropertyValue(name: string): string {
		if (this.props.size === 0) return '';
		const hit = this.props.get(name);
		if (hit !== undefined) return hit.value;
		if (name.startsWith('--')) return '';
		const lower = name.toLowerCase();
		return lower === name ? '' : (this.props.get(lower)?.value ?? '');
	}

	getPropertyPriority(name: string): string {
		if (this.props.size === 0) return '';
		const hit = this.props.get(name);
		if (hit !== undefined) return hit.important ? 'important' : '';
		if (name.startsWith('--')) return '';
		const lower = name.toLowerCase();
		return lower === name
			? ''
			: this.props.get(lower)?.important
				? 'important'
				: '';
	}

	removeProperty(name: string): string {
		if (this.props.size === 0) return '';
		const direct = this.props.get(name);
		const prop =
			direct !== undefined || name.startsWith('--') ? name : name.toLowerCase();
		const prev = (direct ?? this.props.get(prop))?.value ?? '';
		if (this.props.delete(prop)) {
			this.cachedCssText = null;
			this.element._onInlineStylePropChange(prop, '');
			this.element.ownerDocument?._emitMutation({
				kind: 'setStyle',
				nodeId: this.element.nodeId,
				name: prop,
				value: '',
			});
			this.markAttributeDirty();
		}
		return prev;
	}

	entries(): IterableIterator<[string, StylePropertyEntry]> {
		return this.props.entries();
	}

	[key: string]: any;
}

function createStyleProxy(element: VirtualElement): VirtualStyleDeclaration {
	const target = new VirtualStyleDeclaration(element);
	const boundMethods = new Map<string | symbol, unknown>();
	return new Proxy(target, {
		get(obj, prop, receiver) {
			if (typeof prop === 'string' && !(prop in obj)) {
				return obj.props.get(camelToKebab(prop))?.value ?? '';
			}
			const value = Reflect.get(obj, prop, receiver);
			if (typeof value === 'function') {
				let cached = boundMethods.get(prop);
				if (!cached) {
					cached = markNative(
						value.bind(obj),
						typeof prop === 'string' ? prop : value.name,
						value.length,
					);
					boundMethods.set(prop, cached);
				}
				return cached;
			}
			return value;
		},
		has(obj, prop) {
			if (prop in obj) return true;
			if (typeof prop === 'string') {
				const idx = Number(prop);
				if (Number.isInteger(idx) && idx >= 0 && idx < obj.length) {
					return true;
				}
				return isKnownCssStyleProperty(prop);
			}
			return false;
		},
		set(obj, prop, value, receiver) {
			if (typeof prop === 'string' && !(prop in obj)) {
				const str = value === null || value === undefined ? '' : String(value);
				if (str.includes('!')) {
					const parsed = stripCssImportant(str);
					if (parsed.important) {
						obj.setProperty(camelToKebab(prop), parsed.value, 'important');
						return true;
					}
				}
				obj.setProperty(camelToKebab(prop), str);
				return true;
			}
			return Reflect.set(obj, prop, value, receiver);
		},
	});
}

const DOMStringMapPrototype: Record<PropertyKey, unknown> = Object.create(
	Object.prototype,
	{
		[Symbol.toStringTag]: {
			value: 'DOMStringMap',
			configurable: true,
		},
	},
);

const DATASET_ATTR_CACHE_MAX = 256;
const DATASET_INVALID_PROP_RE = /-[a-z]/;
const DATASET_INVALID_ATTR_RE = /[\s"=/>]/;
const datasetAttrCache = new Map<string, string>();

function datasetAttrName(prop: string): string {
	let attr = datasetAttrCache.get(prop);
	if (attr !== undefined) return attr;
	attr = `data-${camelToKebab(prop)}`;
	if (
		!DATASET_INVALID_PROP_RE.test(prop) &&
		!DATASET_INVALID_ATTR_RE.test(attr)
	) {
		if (datasetAttrCache.size >= DATASET_ATTR_CACHE_MAX) {
			datasetAttrCache.clear();
		}
		datasetAttrCache.set(prop, attr);
	}
	return attr;
}

function createDatasetProxy(element: VirtualElement): Record<string, string> {
	// Inherit from Object.prototype with DOMStringMap toStringTag so methods like
	// dataset.hasOwnProperty(...) work without breaking Object.keys or ownKeys.
	const target = Object.create(DOMStringMapPrototype) as Record<string, string>;
	return new Proxy<Record<string, string>>(target, {
		get(obj, prop, receiver) {
			if (typeof prop === 'string') {
				const val = element.getAttribute(datasetAttrName(prop));
				if (val !== null) return val;
			}
			return Reflect.get(obj, prop, receiver);
		},
		set(_target, prop, value) {
			if (typeof prop !== 'string') return false;
			let attr = datasetAttrCache.get(prop);
			if (attr === undefined) {
				if (DATASET_INVALID_PROP_RE.test(prop)) {
					throw createDOMException(
						`Failed to set the '${prop}' property on 'DOMStringMap': '${prop}' is not a valid property name.`,
						'SyntaxError',
					);
				}
				attr = `data-${camelToKebab(prop)}`;
				if (DATASET_INVALID_ATTR_RE.test(attr)) {
					throw createDOMException(
						`Failed to set the '${prop}' property on 'DOMStringMap': '${attr}' is not a valid attribute name.`,
						'InvalidCharacterError',
					);
				}
				if (datasetAttrCache.size >= DATASET_ATTR_CACHE_MAX) {
					datasetAttrCache.clear();
				}
				datasetAttrCache.set(prop, attr);
			}
			element.setAttribute(attr, String(value));
			return true;
		},
		deleteProperty(_target, prop) {
			if (typeof prop !== 'string') return false;
			element.removeAttribute(datasetAttrName(prop));
			return true;
		},
		has(obj, prop) {
			if (
				typeof prop === 'string' &&
				element.hasAttribute(datasetAttrName(prop))
			) {
				return true;
			}
			return Reflect.has(obj, prop);
		},
		ownKeys() {
			return element._datasetKeys();
		},
		getOwnPropertyDescriptor(_target, prop) {
			if (typeof prop !== 'string') return undefined;
			const val = element.getAttribute(datasetAttrName(prop));
			if (val === null) return undefined;
			return {
				enumerable: true,
				configurable: true,
				writable: true,
				value: val,
			};
		},
	});
}

function isCssIdentCharCode(c: number): boolean {
	return (
		(c >= 97 && c <= 122) ||
		(c >= 65 && c <= 90) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 45
	);
}

function stripCssComments(raw: string): string {
	if (!raw.includes('/*')) return raw;
	let out = '';
	let last = 0;
	let quote = '';
	let inUnquotedUrl = false;
	const len = raw.length;
	for (let i = 0; i < len; i++) {
		const ch = raw.charCodeAt(i);
		if (quote) {
			if (ch === 92) i++;
			else if (ch === quote.charCodeAt(0)) quote = '';
			continue;
		}
		if (inUnquotedUrl) {
			if (ch === 41) inUnquotedUrl = false;
			else if (ch === 34 || ch === 39) quote = raw[i];
			continue;
		}
		if (ch === 34 || ch === 39) {
			quote = raw[i];
			continue;
		}
		if (
			ch === 40 &&
			i >= 3 &&
			(raw.charCodeAt(i - 3) | 32) === 117 &&
			(raw.charCodeAt(i - 2) | 32) === 114 &&
			(raw.charCodeAt(i - 1) | 32) === 108 &&
			(i === 3 || !isCssIdentCharCode(raw.charCodeAt(i - 4)))
		) {
			let j = i + 1;
			while (j < len && raw.charCodeAt(j) <= 32) j++;
			if (j < len && raw.charCodeAt(j) !== 34 && raw.charCodeAt(j) !== 39) {
				inUnquotedUrl = true;
			}
			continue;
		}
		if (ch === 47 && i + 1 < len && raw.charCodeAt(i + 1) === 42) {
			out += raw.slice(last, i);
			const end = raw.indexOf('*/', i + 2);
			if (end < 0) return out;
			i = end + 1;
			last = i + 1;
		}
	}
	return last === 0 ? raw : out + raw.slice(last);
}

function splitCssDeclarations(raw: string): string[] {
	raw = stripCssComments(raw);
	const out: string[] = [];
	let start = 0;
	let quote = '';
	let parens = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '(') parens++;
		else if (ch === ')' && parens > 0) parens--;
		else if (ch === ';' && parens === 0) {
			out.push(raw.slice(start, i));
			start = i + 1;
		}
	}
	if (start < raw.length) out.push(raw.slice(start));
	return out;
}

export interface VirtualDocumentTimelineOptions {
	originTime?: number;
}

export class VirtualDocumentTimeline {
	readonly originTime: number;

	constructor(options: VirtualDocumentTimelineOptions | null = {}) {
		const opts = options ?? {};
		const originTime = opts.originTime;
		this.originTime =
			typeof originTime === 'number' && Number.isFinite(originTime)
				? originTime
				: 0;
	}

	get currentTime(): number | null {
		const now =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
		return Math.max(0, now - this.originTime);
	}
}

export interface VirtualKeyframeEffectOptions {
	id?: string;
	duration?: number | 'auto';
	delay?: number;
	endDelay?: number;
	iterations?: number;
	iterationStart?: number;
	direction?: 'normal' | 'reverse' | 'alternate' | 'alternate-reverse';
	easing?: string;
	fill?: 'none' | 'forwards' | 'backwards' | 'both' | 'auto';
	composite?: 'replace' | 'add' | 'accumulate';
	pseudoElement?: string | null;
}

function isKeyframeMetaKey(key: string): boolean {
	return key === 'offset' || key === 'easing' || key === 'composite';
}

function expandKeyframes(
	keyframes: Record<string, unknown>[] | Record<string, unknown> | null,
): Record<string, unknown>[] {
	if (!keyframes) return [];
	if (Array.isArray(keyframes)) {
		const out: Record<string, unknown>[] = [];
		for (let i = 0; i < keyframes.length; i++) {
			const k = keyframes[i];
			if (k && typeof k === 'object') out.push({ ...k });
		}
		return out;
	}
	if (typeof keyframes !== 'object') return [];
	let maxLen = 0;
	const keys: string[] = [];
	for (const k in keyframes) {
		if (!Object.prototype.hasOwnProperty.call(keyframes, k)) continue;
		keys.push(k);
		const v = keyframes[k];
		if (!isKeyframeMetaKey(k) && Array.isArray(v) && v.length > maxLen) {
			maxLen = v.length;
		}
	}
	if (maxLen === 0) {
		return [{ ...keyframes }];
	}
	const out: Record<string, unknown>[] = new Array(maxLen);
	for (let i = 0; i < maxLen; i++) {
		const frame: Record<string, unknown> = Object.create(null);
		for (let j = 0; j < keys.length; j++) {
			const k = keys[j];
			const v = keyframes[k];
			if (Array.isArray(v)) {
				if (v.length === 0) continue;
				if (v.length === maxLen) {
					frame[k] = v[i];
				} else if (maxLen === 1) {
					frame[k] = v[0];
				} else if (!isKeyframeMetaKey(k)) {
					const idx = Math.round((i / (maxLen - 1)) * (v.length - 1));
					frame[k] = v[idx];
				}
			} else if (v !== undefined) {
				frame[k] = v;
			}
		}
		out[i] = frame;
	}
	return out;
}

export class VirtualKeyframeEffect {
	target: VirtualElement | null;
	pseudoElement: string | null = null;
	composite: 'replace' | 'add' | 'accumulate' = 'replace';
	private _keyframes: Record<string, unknown>[] = [];
	private _timing: Record<string, unknown>;

	constructor(
		target: VirtualElement | null,
		keyframes: Record<string, unknown>[] | Record<string, unknown> | null,
		options?: number | VirtualKeyframeEffectOptions,
	) {
		this.target = target;
		this._timing = {
			duration:
				typeof options === 'number' ? options : (options?.duration ?? 0),
			delay: typeof options === 'object' && options ? (options.delay ?? 0) : 0,
			endDelay:
				typeof options === 'object' && options ? (options.endDelay ?? 0) : 0,
			iterations:
				typeof options === 'object' && options ? (options.iterations ?? 1) : 1,
			iterationStart:
				typeof options === 'object' && options
					? (options.iterationStart ?? 0)
					: 0,
			direction:
				typeof options === 'object' && options
					? (options.direction ?? 'normal')
					: 'normal',
			easing:
				typeof options === 'object' && options
					? (options.easing ?? 'linear')
					: 'linear',
			fill:
				typeof options === 'object' && options
					? (options.fill ?? 'auto')
					: 'auto',
		};
		if (typeof options === 'object' && options) {
			const pseudoElement = options.pseudoElement;
			if (pseudoElement !== undefined) {
				this.pseudoElement = pseudoElement;
			}
			const composite = options.composite;
			if (composite) {
				this.composite = composite;
			}
		}
		this.setKeyframes(keyframes);
	}

	getKeyframes(): Record<string, unknown>[] {
		const frames = this._keyframes;
		const len = frames.length;
		const out = new Array<Record<string, unknown>>(len);
		for (let i = 0; i < len; i++) {
			out[i] = { ...frames[i] };
		}
		return out;
	}

	setKeyframes(
		keyframes: Record<string, unknown>[] | Record<string, unknown> | null,
	): void {
		this._keyframes = expandKeyframes(keyframes);
	}

	/** @internal */
	_getBoundaryKeyframe(useStart: boolean): Record<string, unknown> | null {
		const frames = this._keyframes;
		const n = frames.length;
		if (n === 0) return null;
		if (n === 1) return frames[0];
		let chosenIdx = useStart ? 0 : n - 1;
		let chosenOffset = useStart ? Infinity : -Infinity;
		for (let i = 0; i < n; i++) {
			const rawOffset = frames[i].offset;
			const offset =
				typeof rawOffset === 'number' && Number.isFinite(rawOffset)
					? rawOffset
					: i === 0
						? 0
						: i === n - 1
							? 1
							: null;
			if (offset === null) continue;
			if (useStart) {
				if (offset < chosenOffset) {
					chosenOffset = offset;
					chosenIdx = i;
				}
			} else if (offset >= chosenOffset) {
				chosenOffset = offset;
				chosenIdx = i;
			}
		}
		return frames[chosenIdx];
	}

	getTiming(): Record<string, unknown> {
		return { ...this._timing };
	}

	getComputedTiming(): Record<string, unknown> {
		const rawDur = this._timing.duration;
		const dur =
			typeof rawDur === 'number' && Number.isFinite(rawDur) ? rawDur : 0;
		const iterations =
			typeof this._timing.iterations === 'number' ? this._timing.iterations : 1;
		return {
			...this._timing,
			activeDuration: dur * iterations,
			localTime: null,
			progress: null,
			currentIteration: null,
		};
	}

	updateTiming(timing: Record<string, unknown> = {}): void {
		Object.assign(this._timing, timing);
	}
}

export class VirtualAnimation extends VirtualEventTarget {
	id = '';
	effect: VirtualKeyframeEffect | null;
	timeline: VirtualDocumentTimeline | null;
	startTime: number | null = null;
	currentTime: number | null = null;
	playbackRate = 1;
	playState: 'idle' | 'running' | 'paused' | 'finished' = 'idle';
	replaceState: 'active' | 'removed' | 'persisted' = 'active';
	onfinish: ((ev: VirtualEvent) => void) | null = null;
	oncancel: ((ev: VirtualEvent) => void) | null = null;
	onremove: ((ev: VirtualEvent) => void) | null = null;

	private _finishedPromise: Promise<VirtualAnimation> | null = null;
	private _resolveFinished: ((anim: VirtualAnimation) => void) | null = null;
	private _rejectFinished: ((reason?: unknown) => void) | null = null;
	private _readyPromise: Promise<VirtualAnimation> | null = null;
	private _finishTimer: ReturnType<typeof setTimeout> | null = null;
	private _cancelled = false;

	constructor(
		effect: VirtualKeyframeEffect | null = null,
		timeline: VirtualDocumentTimeline | null = null,
	) {
		super();
		this.effect = effect;
		this.timeline = timeline;
	}

	private _shouldFillForwards(): boolean {
		const fill = this.effect?.getTiming().fill;
		return fill === 'forwards' || fill === 'both';
	}

	private _isFinalReversed(): boolean {
		const timing = this.effect?.getTiming();
		const direction =
			typeof timing?.direction === 'string' ? timing.direction : 'normal';
		const rawIter = timing?.iterations;
		const iter =
			typeof rawIter === 'number' && Number.isFinite(rawIter)
				? Math.max(0, rawIter)
				: 1;
		let reversed = false;
		if (direction === 'reverse') {
			reversed = true;
		} else if (direction === 'alternate') {
			reversed = iter > 0 && iter % 2 === 0;
		} else if (direction === 'alternate-reverse') {
			reversed = !(iter > 0 && iter % 2 === 0);
		}
		if (this.playbackRate < 0) {
			reversed = !reversed;
		}
		return reversed;
	}

	private _applyKeyframeStyles(useStart: boolean): void {
		const effect = this.effect;
		const target = effect?.target;
		if (!effect || !target) return;
		const frame = effect._getBoundaryKeyframe(useStart);
		if (!frame) return;
		for (const key in frame) {
			if (!Object.prototype.hasOwnProperty.call(frame, key)) continue;
			if (isKeyframeMetaKey(key)) continue;
			const val = frame[key];
			if (typeof val !== 'string' && typeof val !== 'number') continue;
			const cssProp = key.startsWith('--') ? key : camelToKebab(key);
			target.style.setProperty(cssProp, String(val));
		}
	}

	private _scheduleAutoFinish(): void {
		if (this._finishTimer !== null) {
			clearTimeout(this._finishTimer);
			this._finishTimer = null;
		}
		const timing = this.effect?.getTiming();
		const iterations =
			typeof timing?.iterations === 'number' ? timing.iterations : 1;
		if (iterations === Infinity) {
			this.playState = 'running';
			return;
		}
		const rawDuration = timing?.duration;
		const duration =
			typeof rawDuration === 'number' && Number.isFinite(rawDuration)
				? Math.max(0, rawDuration)
				: 0;
		if (duration === 0) {
			this.finish();
			return;
		}
		this.playState = 'running';
		this._finishTimer = setTimeout(
			() => {
				this._finishTimer = null;
				if (this.playState === 'running') {
					this.finish();
				}
			},
			Math.min(duration, 16),
		);
	}

	get finished(): Promise<VirtualAnimation> {
		if (!this._finishedPromise) {
			if (this.playState === 'finished') {
				this._finishedPromise = Promise.resolve(this);
			} else if (this._cancelled) {
				this._finishedPromise = Promise.reject(
					createDOMException('Animation was cancelled', 'AbortError'),
				);
			} else {
				this._finishedPromise = new Promise<VirtualAnimation>(
					(resolve, reject) => {
						this._resolveFinished = resolve;
						this._rejectFinished = reject;
					},
				);
			}
		}
		return this._finishedPromise;
	}

	get ready(): Promise<VirtualAnimation> {
		if (!this._readyPromise) {
			this._readyPromise = Promise.resolve(this);
		}
		return this._readyPromise;
	}

	play(): void {
		const shouldResetFinished =
			this.playState === 'finished' || this._cancelled;
		this._cancelled = false;
		if (shouldResetFinished) {
			this._finishedPromise = null;
			this._resolveFinished = null;
			this._rejectFinished = null;
		}
		if (this.startTime === null) this.startTime = 0;
		if (this.currentTime === null) this.currentTime = 0;
		this._scheduleAutoFinish();
	}

	pause(): void {
		if (this._finishTimer !== null) {
			clearTimeout(this._finishTimer);
			this._finishTimer = null;
		}
		this.playState = 'paused';
	}

	finish(): void {
		if (this._finishTimer !== null) {
			clearTimeout(this._finishTimer);
			this._finishTimer = null;
		}
		this._cancelled = false;
		this.playState = 'finished';
		const rawDuration = this.effect?.getTiming().duration;
		if (typeof rawDuration === 'number' && Number.isFinite(rawDuration)) {
			this.currentTime = rawDuration;
		}
		if (this._shouldFillForwards()) {
			this._applyKeyframeStyles(this._isFinalReversed());
		}
		if (this._resolveFinished) {
			const res = this._resolveFinished;
			this._resolveFinished = null;
			this._rejectFinished = null;
			res(this);
		}
		const ev = new VirtualEvent('finish');
		if (typeof this.onfinish === 'function') {
			this.onfinish.call(this, ev);
		}
		this.dispatchEvent(ev);
	}

	commitStyles(): void {
		if (!this.effect?.target) return;
		const timing = this.effect.getTiming();
		const rawDuration = timing.duration;
		const duration =
			typeof rawDuration === 'number' && Number.isFinite(rawDuration)
				? Math.max(0, rawDuration)
				: 0;
		const atStart =
			this.playState === 'paused' && duration > 0 && this.currentTime === 0;
		if (atStart) {
			const direction =
				typeof timing.direction === 'string' ? timing.direction : 'normal';
			let startReversed =
				direction === 'reverse' || direction === 'alternate-reverse';
			if (this.playbackRate < 0) {
				startReversed = !startReversed;
			}
			this._applyKeyframeStyles(!startReversed);
			return;
		}
		this._applyKeyframeStyles(this._isFinalReversed());
	}

	cancel(): void {
		if (this._finishTimer !== null) {
			clearTimeout(this._finishTimer);
			this._finishTimer = null;
		}
		this._cancelled = true;
		this.playState = 'idle';
		this.currentTime = null;
		if (this._rejectFinished) {
			const rej = this._rejectFinished;
			this._resolveFinished = null;
			this._rejectFinished = null;
			rej(createDOMException('Animation was cancelled', 'AbortError'));
		}
		const ev = new VirtualEvent('cancel');
		if (typeof this.oncancel === 'function') {
			this.oncancel.call(this, ev);
		}
		this.dispatchEvent(ev);
	}

	reverse(): void {
		this.playbackRate = -this.playbackRate;
	}

	persist(): void {
		this.replaceState = 'persisted';
	}

	updatePlaybackRate(rate: number): void {
		this.playbackRate = Number(rate);
	}
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const isSvgHtmlIntegrationPoint = (name: string): boolean =>
	name === 'foreignObject' ||
	name === 'foreignobject' ||
	name === 'desc' ||
	name === 'title';
const isMathMlTextIntegrationPoint = (name: string): boolean =>
	name === 'mi' ||
	name === 'mo' ||
	name === 'mn' ||
	name === 'ms' ||
	name === 'mtext';

export class VirtualSVGAnimatedString {
	readonly [Symbol.toStringTag] = 'SVGAnimatedString';
	private readonly el: VirtualElement;

	constructor(el: VirtualElement) {
		this.el = el;
	}

	get baseVal(): string {
		return this.el.getAttribute('class') ?? '';
	}

	set baseVal(value: string) {
		this.el.setAttribute('class', String(value ?? ''));
	}

	get animVal(): string {
		return this.el.getAttribute('class') ?? '';
	}

	toString(): string {
		return this.baseVal;
	}
}

const XML_ATTR_NAME_RE =
	// eslint-disable-next-line no-misleading-character-class
	/^[A-Za-z_:\u00C0-\u02FF\u0370-\u1FFF\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD][A-Za-z0-9_.:\-\u00B7\u00C0-\u02FF\u0300-\u1FFF\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]*$/;

function isValidAttrName(name: string): boolean {
	const len = name.length;
	if (len === 0) return false;
	const c0 = name.charCodeAt(0);
	if (!(
		(c0 >= 97 && c0 <= 122) ||
		(c0 >= 65 && c0 <= 90) ||
		c0 === 95 ||
		c0 === 58
	)) {
		return c0 >= 0x80 && XML_ATTR_NAME_RE.test(name);
	}
	for (let i = 1; i < len; i++) {
		const c = name.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 45 ||
			c === 95 ||
			c === 58 ||
			c === 46
		) {
			continue;
		}
		if (c >= 0x80) return XML_ATTR_NAME_RE.test(name);
		return false;
	}
	return true;
}

function isShadowHostAllowed(tag: string): boolean {
	switch (tag) {
		case 'article':
		case 'aside':
		case 'blockquote':
		case 'body':
		case 'div':
		case 'footer':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
		case 'header':
		case 'main':
		case 'nav':
		case 'p':
		case 'section':
		case 'span':
			return true;
		default:
			return false;
	}
}

function isForbiddenCustomElementName(name: string): boolean {
	switch (name) {
		case 'annotation-xml':
		case 'color-profile':
		case 'font-face':
		case 'font-face-src':
		case 'font-face-uri':
		case 'font-face-format':
		case 'font-face-name':
		case 'missing-glyph':
			return true;
		default:
			return false;
	}
}

function isValidShadowHost(
	namespaceURI: string | null,
	localName: string,
): boolean {
	if (namespaceURI !== HTML_NS) return false;
	if (isShadowHostAllowed(localName)) return true;
	return localName.includes('-') && !isForbiddenCustomElementName(localName);
}

const elementPrefixes = new WeakMap<VirtualElement, string>();

function parseFastTabIndex(raw: string): number {
	const len = raw.length;
	if (len === 1) {
		const c0 = raw.charCodeAt(0);
		if (c0 >= 48 && c0 <= 57) return c0 - 48;
	} else if (len === 2 && raw.charCodeAt(0) === 45) {
		const c1 = raw.charCodeAt(1);
		if (c1 >= 48 && c1 <= 57) return c1 === 48 ? 0 : -(c1 - 48);
	}
	return Number.parseInt(raw, 10);
}

function hasValidTabIndex(el: VirtualElement): boolean {
	const raw = el.getAttribute('tabindex');
	if (raw === null) return false;
	return Number.isFinite(parseFastTabIndex(raw));
}

function isNativelyFocusable(el: VirtualElement): boolean {
	const tag = el.localName;
	if (isFocusableTag(tag)) return true;
	if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return true;
	if ((tag === 'audio' || tag === 'video') && el.hasAttribute('controls')) {
		return true;
	}
	const ce = el.getAttribute('contenteditable');
	if (ce !== null) {
		if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
		if (ce === 'false') return false;
		const lower = ce.toLowerCase();
		if (lower === '' || lower === 'true' || lower === 'plaintext-only') {
			return true;
		}
	}
	return false;
}

export function isElementUnfocusable(el: VirtualElement): boolean {
	if (!el.isConnected || el.matches(':disabled')) return true;
	const tag = el.localName;
	if (tag === 'input') {
		const t = el.getAttribute('type');
		if (
			t &&
			t.length === 6 &&
			(t === 'hidden' || t.toLowerCase() === 'hidden')
		) {
			return true;
		}
	}
	if (!hasValidTabIndex(el) && !isNativelyFocusable(el)) {
		return true;
	}
	let cur: VirtualElement | null = el;
	while (cur) {
		if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true;
		cur = cur.parentElement;
	}
	return false;
}

function htmlUpperTag(tagName: string): string {
	switch (tagName) {
		case 'div':
			return 'DIV';
		case 'span':
			return 'SPAN';
		case 'a':
			return 'A';
		case 'p':
			return 'P';
		case 'li':
			return 'LI';
		case 'ul':
			return 'UL';
		case 'ol':
			return 'OL';
		case 'img':
			return 'IMG';
		case 'input':
			return 'INPUT';
		case 'button':
			return 'BUTTON';
		case 'form':
			return 'FORM';
		case 'label':
			return 'LABEL';
		case 'select':
			return 'SELECT';
		case 'option':
			return 'OPTION';
		case 'textarea':
			return 'TEXTAREA';
		case 'script':
			return 'SCRIPT';
		case 'style':
			return 'STYLE';
		case 'link':
			return 'LINK';
		case 'meta':
			return 'META';
		case 'head':
			return 'HEAD';
		case 'body':
			return 'BODY';
		case 'html':
			return 'HTML';
		case 'title':
			return 'TITLE';
		case 'h1':
			return 'H1';
		case 'h2':
			return 'H2';
		case 'h3':
			return 'H3';
		case 'h4':
			return 'H4';
		case 'h5':
			return 'H5';
		case 'h6':
			return 'H6';
		case 'section':
			return 'SECTION';
		case 'article':
			return 'ARTICLE';
		case 'header':
			return 'HEADER';
		case 'footer':
			return 'FOOTER';
		case 'nav':
			return 'NAV';
		case 'main':
			return 'MAIN';
		case 'aside':
			return 'ASIDE';
		case 'table':
			return 'TABLE';
		case 'thead':
			return 'THEAD';
		case 'tbody':
			return 'TBODY';
		case 'tr':
			return 'TR';
		case 'td':
			return 'TD';
		case 'th':
			return 'TH';
		case 'br':
			return 'BR';
		case 'hr':
			return 'HR';
		default:
			return tagName.toUpperCase();
	}
}

export class VirtualElement extends VirtualNode implements SelectorElement {
	declare readonly nodeType: number;
	readonly localName: string;
	readonly tagName: string;
	/** @internal */
	_namespaceURI: string | null;
	declare readonly content: VirtualDocumentFragment | undefined;

	/** @internal */
	declare _vdomShadowRoot: VirtualShadowRoot | null;
	/** @internal */
	declare _isCustomElementDefined: boolean;
	/** @internal True once any `on*` attribute has been written on this element. */
	declare _hasOnAttr: boolean;
	declare private attrs: Map<string, string> | null;
	declare private _classList: VirtualTokenList | null;
	declare private _svgClassName: VirtualSVGAnimatedString | null;
	declare private _style: VirtualStyleDeclaration | null;
	declare private _dataset: Record<string, string> | null;
	declare private _liveValue: string;
	declare private _liveValueDirty: boolean;
	declare private _liveChecked: boolean;
	declare private _liveCheckedDirty: boolean;
	declare private _liveSelected: boolean;
	declare private _liveSelectedDirty: boolean;
	declare private _liveSelectedIndexExplicit: boolean;
	declare private _liveScrollTop: number;
	declare private _liveScrollLeft: number;
	declare private _liveScrollTopDirty: boolean;
	declare private _liveScrollLeftDirty: boolean;
	declare private _scrollEventQueued: boolean;
	declare private _animations: VirtualAnimation[] | null;
	/** @internal */
	declare _inlineGeom: InlineGeometryState | null;
	/** @internal */
	declare _zeroGeomVer: number;

	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName: string,
		namespaceURI: string | null = HTML_NS,
	) {
		super(ownerDocument, nodeId);
		const colon = tagName.indexOf(':');
		if (colon > 0) {
			elementPrefixes.set(this, tagName.slice(0, colon));
		}
		const local = colon >= 0 ? tagName.slice(colon + 1) : tagName;
		const isHtmlInHtmlDoc = namespaceURI === HTML_NS && !ownerDocument._isXML;
		this.localName = local;
		this.tagName = isHtmlInHtmlDoc ? htmlUpperTag(tagName) : tagName;
		this._namespaceURI = namespaceURI;
		if (this.localName === 'template') {
			(this as { content?: VirtualDocumentFragment }).content = ownerDocument
				._getTemplateContentsOwnerDocument()
				.createDocumentFragment();
		}
	}

	get nodeName(): string {
		return this.tagName;
	}

	get prefix(): string | null {
		return elementPrefixes.get(this) ?? null;
	}

	get namespaceURI(): string | null {
		return this._namespaceURI;
	}

	get shadowRoot(): VirtualShadowRoot | null {
		return this._vdomShadowRoot && this._vdomShadowRoot.mode === 'open'
			? this._vdomShadowRoot
			: null;
	}

	get slot(): string {
		return this.getAttribute('slot') ?? '';
	}

	set slot(value: string) {
		this.setAttribute('slot', String(value));
	}

	get assignedSlot(): VirtualElement | null {
		const parent = this._parentNode;
		if (!(parent instanceof VirtualElement)) return null;
		const sr = parent._vdomShadowRoot;
		if (!sr || sr.mode !== 'open') return null;
		return findAssignedSlotForSlottable(sr, this);
	}

	attachShadow(init: VirtualShadowRootInit): VirtualShadowRoot {
		const mode = init?.mode;
		if (!init || (mode !== 'open' && mode !== 'closed')) {
			throw new TypeError(
				"Failed to execute 'attachShadow': The provided mode is not 'open' or 'closed'.",
			);
		}
		const slotAssignment = init.slotAssignment;
		if (
			slotAssignment !== undefined &&
			slotAssignment !== 'named' &&
			slotAssignment !== 'manual'
		) {
			throw new TypeError(
				"Failed to execute 'attachShadow': The provided slotAssignment is not 'named' or 'manual'.",
			);
		}
		if (!isValidShadowHost(this._namespaceURI, this.localName)) {
			throw createDOMException(
				`Failed to execute 'attachShadow' on 'Element': This element ('${this.localName}') does not support attachShadow`,
				'NotSupportedError',
			);
		}
		if (this._vdomShadowRoot !== null) {
			// Per HTML Living Standard (Declarative Shadow DOM hydration): calling
			// attachShadow() on a host with a declarative shadow root of matching
			// mode clears its children, marks it non-declarative, and returns it.
			if (
				this._vdomShadowRoot._declarative &&
				this._vdomShadowRoot.mode === mode
			) {
				this._vdomShadowRoot._removeAllChildren();
				this._vdomShadowRoot._declarative = false;
				return this._vdomShadowRoot;
			}
			throw createDOMException(
				"Failed to execute 'attachShadow': Shadow root cannot be created on a host which already hosts a shadow tree.",
				'NotSupportedError',
			);
		}
		const sr = this._ownerDocument!._createShadowRoot(this, init);
		this._vdomShadowRoot = sr;
		return sr;
	}

	focus(): void {
		const doc = this._ownerDocument;
		if (!doc || isElementUnfocusable(this)) return;
		const prev = doc._vdomActiveElement;
		if (prev === this) {
			if (!doc._suppressHostFocusSync && this.nodeId > 0) {
				doc._onFocusChange?.(this.nodeId, true);
			}
			return;
		}
		doc._setActiveElement(this);
		if (!doc._suppressHostFocusSync && this.nodeId > 0) {
			doc._onFocusChange?.(this.nodeId, true);
		}
		if (prev && prev !== this) {
			prev.dispatchEvent(createFocusEvent('blur', false, this));
			prev.dispatchEvent(createFocusEvent('focusout', true, this));
		}
		this.dispatchEvent(createFocusEvent('focus', false, prev ?? null));
		this.dispatchEvent(createFocusEvent('focusin', true, prev ?? null));
	}

	blur(): void {
		const doc = this._ownerDocument;
		if (!doc) return;
		if (doc._vdomActiveElement !== this) return;
		doc._setActiveElement(null);
		if (!doc._suppressHostFocusSync && this.nodeId > 0) {
			doc._onFocusChange?.(this.nodeId, false);
		}
		this.dispatchEvent(createFocusEvent('blur', false, null));
		this.dispatchEvent(createFocusEvent('focusout', true, null));
	}

	requestPointerLock(options?: unknown): Promise<void> {
		const doc = this._ownerDocument;
		if (doc?._onRequestPointerLock) {
			return doc._onRequestPointerLock(this, options);
		}
		if (doc) {
			doc._pointerLockElement = this;
			doc.dispatchEvent(
				new VirtualEvent('pointerlockchange', {
					bubbles: false,
					cancelable: false,
				}),
			);
		}
		return Promise.resolve();
	}

	requestFullscreen(options?: unknown): Promise<void> {
		const doc = this._ownerDocument;
		if (doc?._onRequestFullscreen) {
			return doc._onRequestFullscreen(this, options);
		}
		if (doc) {
			doc._fullscreenElement = this;
			this.dispatchEvent(
				new VirtualEvent('fullscreenchange', {
					bubbles: true,
					cancelable: false,
					composed: true,
				}),
			);
		}
		return Promise.resolve();
	}

	get id(): string {
		return this.attrs?.get('id') ?? '';
	}

	set id(value: string) {
		this.setAttribute('id', value);
	}

	// SVGElement overrides className with SVGAnimatedString, so the base getter uses any.
	get className(): any {
		if (this._namespaceURI === SVG_NS) {
			if (!this._svgClassName) {
				this._svgClassName = new VirtualSVGAnimatedString(this);
			}
			return this._svgClassName;
		}
		return this.attrs?.get('class') ?? '';
	}

	set className(value: any) {
		if (
			this._namespaceURI === SVG_NS &&
			value instanceof VirtualSVGAnimatedString
		) {
			this.setAttribute('class', value.baseVal);
			return;
		}
		this.setAttribute('class', String(value ?? ''));
	}

	get value(): string {
		if (this.localName === 'textarea') {
			return this._liveValueDirty ? this._liveValue : this.textContent;
		}
		if (this.localName === 'select') {
			const opts = this.options;
			const idx = this.selectedIndex;
			return idx >= 0 && idx < opts.length ? opts[idx].value : '';
		}
		if (this.localName === 'option') {
			return this.attrs?.has('value')
				? this.getAttribute('value')!
				: this.textContent;
		}
		return this._liveValueDirty
			? this._liveValue
			: (this.getAttribute('value') ?? '');
	}

	set value(val: string) {
		const str = String(val);
		if (this.localName === 'select') {
			const opts = this.options;
			let matched = -1;
			for (let i = 0; i < opts.length; i++) {
				if (opts[i].value === str) {
					matched = i;
					break;
				}
			}
			this.selectedIndex = matched;
			return;
		}
		if (this.localName === 'option') {
			this.setAttribute('value', str);
			return;
		}
		this._liveValue = str;
		this._liveValueDirty = true;
		const doc = this._ownerDocument;
		if (
			doc &&
			!doc._suppressHostValueSync &&
			this.nodeId > 0 &&
			(this.localName === 'input' ||
				this.localName === 'textarea' ||
				this.localName === 'select')
		) {
			doc._onValueChange?.(this.nodeId, str);
		}
	}

	/** @internal Updates live control value from host ViewportHost without echoing a mutation back or tripping framework own-property value trackers (e.g. React _valueTracker). */
	_syncValueFromHost(val: string): void {
		const str = String(val);
		const doc = this._ownerDocument;
		const prevSuppress = doc ? doc._suppressHostValueSync : false;
		if (doc) doc._suppressHostValueSync = true;
		try {
			this._liveValue = str;
			this._liveValueDirty = true;
			let proto = Object.getPrototypeOf(this);
			let protoSetter: ((v: string) => void) | undefined;
			while (proto && proto !== Object.prototype) {
				const desc = Object.getOwnPropertyDescriptor(proto, 'value');
				if (desc && typeof desc.set === 'function') {
					protoSetter = desc.set;
					break;
				}
				proto = Object.getPrototypeOf(proto);
			}
			if (protoSetter) {
				protoSetter.call(this, str);
			} else {
				const rec = this as unknown as {
					_value?: string;
					_dirtyValue?: boolean;
				};
				rec._value = str;
				rec._dirtyValue = true;
			}
		} finally {
			if (doc) doc._suppressHostValueSync = prevSuppress;
		}
	}

	/** @internal Updates live checkedness from host ViewportHost without tripping framework own-property checked trackers (e.g. React _valueTracker). */
	_syncCheckedFromHost(checked: boolean): void {
		const next = Boolean(checked);
		let proto = Object.getPrototypeOf(this);
		let protoSetter: ((v: boolean) => void) | undefined;
		while (proto && proto !== Object.prototype) {
			const desc = Object.getOwnPropertyDescriptor(proto, 'checked');
			if (desc && typeof desc.set === 'function') {
				protoSetter = desc.set;
				break;
			}
			proto = Object.getPrototypeOf(proto);
		}
		if (protoSetter) {
			protoSetter.call(this, next);
		} else {
			const rec = this as unknown as {
				_checked?: boolean;
				_dirtyChecked?: boolean;
			};
			rec._checked = next;
			rec._dirtyChecked = true;
		}
	}

	/** @internal Invalidates ScopedStyleEngine cached styles for this element and following siblings. */
	_invalidateStyleState(): void {
		this._ownStyleVer++;
		if (this._parentNode && this._nextSibling) {
			this._parentNode._childListVer++;
		}
	}

	get checked(): boolean {
		return this._liveCheckedDirty
			? this._liveChecked
			: (this.attrs?.has('checked') ?? false);
	}

	set checked(val: boolean) {
		const prev = this.checked;
		const next = Boolean(val);
		this._liveChecked = next;
		this._liveCheckedDirty = true;
		if (prev !== next) {
			this._invalidateStyleState();
		}
	}

	get selected(): boolean {
		return this._liveSelectedDirty
			? this._liveSelected
			: (this.attrs?.has('selected') ?? false);
	}

	set selected(val: boolean) {
		const prev = this.selected;
		const next = Boolean(val);
		this._liveSelected = next;
		this._liveSelectedDirty = true;
		if (prev !== next) {
			this._invalidateStyleState();
		}
	}

	get disabled(): boolean {
		return this.attrs?.has('disabled') ?? false;
	}

	set disabled(val: boolean) {
		if (val) this.setAttribute('disabled', '');
		else this.removeAttribute('disabled');
	}

	get hidden(): boolean {
		return this.attrs?.has('hidden') ?? false;
	}

	set hidden(val: boolean) {
		if (val) this.setAttribute('hidden', '');
		else this.removeAttribute('hidden');
	}

	get draggable(): boolean {
		const raw = this.getAttribute('draggable');
		if (raw !== null) {
			if (raw === 'true') return true;
			if (raw === 'false') return false;
			if (raw.length === 4 && raw.toLowerCase() === 'true') return true;
			if (raw.length === 5 && raw.toLowerCase() === 'false') return false;
		}
		if (this.localName === 'img') return true;
		if (this.localName === 'a' && this.hasAttribute('href')) return true;
		return false;
	}

	set draggable(val: boolean) {
		this.setAttribute('draggable', val ? 'true' : 'false');
	}

	get spellcheck(): boolean {
		const raw = this.getAttribute('spellcheck');
		if (
			raw !== null &&
			(raw === 'false' || (raw.length === 5 && raw.toLowerCase() === 'false'))
		) {
			return false;
		}
		return true;
	}

	set spellcheck(val: boolean) {
		this.setAttribute('spellcheck', val ? 'true' : 'false');
	}

	get translate(): boolean {
		const raw = this.getAttribute('translate');
		if (raw !== null) {
			if (raw === '' || raw === 'yes') return true;
			if (raw === 'no') return false;
			if (raw.length === 3 && raw.toLowerCase() === 'yes') return true;
			if (raw.length === 2 && raw.toLowerCase() === 'no') return false;
		}
		const parent = this.parentElement;
		return parent ? parent.translate : true;
	}

	set translate(val: boolean) {
		this.setAttribute('translate', val ? 'yes' : 'no');
	}

	get readOnly(): boolean {
		return this.attrs?.has('readonly') ?? false;
	}

	set readOnly(val: boolean) {
		if (val) this.setAttribute('readonly', '');
		else this.removeAttribute('readonly');
	}

	get type(): string {
		const attr = this.getAttribute('type');
		if (attr !== null) return attr;
		if (this.localName === 'input') return 'text';
		if (this.localName === 'button') return 'submit';
		if (this.localName === 'textarea') return 'textarea';
		if (this.localName === 'select') {
			return this.attrs?.has('multiple') ? 'select-multiple' : 'select-one';
		}
		return '';
	}

	set type(val: string) {
		this.setAttribute('type', String(val));
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(val: string) {
		this.setAttribute('name', String(val));
	}

	// SVGUseElement overrides href with SVGAnimatedString, so the base getter uses any.
	get href(): any {
		return resolveElementUrl(this._ownerDocument, this.getAttribute('href'));
	}

	set href(val: any) {
		this.setAttribute('href', String(val));
	}

	get src(): string {
		return resolveElementUrl(this._ownerDocument, this.getAttribute('src'));
	}

	set src(val: string) {
		this.setAttribute('src', String(val));
	}

	get alt(): string {
		return this.getAttribute('alt') ?? '';
	}

	set alt(val: string) {
		this.setAttribute('alt', String(val));
	}

	get placeholder(): string {
		return this.getAttribute('placeholder') ?? '';
	}

	set placeholder(val: string) {
		this.setAttribute('placeholder', String(val));
	}

	get tabIndex(): number {
		const raw = this.getAttribute('tabindex');
		if (raw !== null) {
			const parsed = parseFastTabIndex(raw);
			if (Number.isFinite(parsed)) return parsed;
		}
		if (
			(this.localName === 'a' || this.localName === 'area') &&
			this.attrs?.has('href')
		) {
			return 0;
		}
		return isFocusableTag(this.localName) ? 0 : -1;
	}

	set tabIndex(val: number) {
		const raw = Number(val);
		const normalized = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		this.setAttribute('tabindex', String(normalized));
	}

	get title(): string {
		return this.getAttribute('title') ?? '';
	}

	set title(val: string) {
		this.setAttribute('title', String(val));
	}

	private _optionsCache: VirtualElement[] | null = null;
	private _optionsCacheVer = -1;

	get options(): VirtualElement[] {
		if (this.localName !== 'select') return [];
		if (this._ownerDocument && this.isConnected) {
			const ver = this._ownerDocument._layoutMutationVersion;
			if (this._optionsCache !== null && this._optionsCacheVer === ver) {
				return this._optionsCache;
			}
			const opts = getElementsByTagNameIn(this, 'option');
			this._optionsCache = opts;
			this._optionsCacheVer = ver;
			return opts;
		}
		return getElementsByTagNameIn(this, 'option');
	}

	get selectedIndex(): number {
		if (this.localName !== 'select') return -1;
		const opts = this.options;
		for (let i = 0; i < opts.length; i++) {
			if (opts[i].selected) return i;
		}
		if (
			opts.length > 0 &&
			!this.attrs?.has('multiple') &&
			!this._liveSelectedIndexExplicit
		) {
			for (let i = 0; i < opts.length; i++) {
				if (!opts[i].disabled) return i;
			}
		}
		return -1;
	}

	set selectedIndex(val: number) {
		if (this.localName !== 'select') return;
		const n = Number(val);
		const idx = Number.isFinite(n) ? Math.trunc(n) : 0;
		const opts = this.options;
		this._liveSelectedIndexExplicit = idx < 0 || idx >= opts.length;
		for (let i = 0; i < opts.length; i++) {
			opts[i].selected = i === idx;
		}
	}

	private _formElementsCache: VirtualElement[] | null = null;
	private _formElementsVersion = -1;
	private _formElementsCollection: VirtualHTMLFormControlsCollection | null =
		null;

	private _collectFormElements(): VirtualElement[] {
		if (this.localName !== 'form') return [];
		const doc = this.ownerDocument;
		const version = doc ? doc._layoutMutationVersion : -1;
		if (
			doc &&
			this._formElementsCache !== null &&
			this._formElementsVersion === version
		) {
			return this._formElementsCache;
		}
		const out: VirtualElement[] = [];
		const stack: VirtualNode[] = [];
		const formId = this.id;
		const root: VirtualNode = formId && this.isConnected && doc ? doc : this;
		const rootChildren = root._childNodes;
		for (let i = rootChildren.length - 1; i >= 0; i--) {
			stack.push(rootChildren[i]);
		}
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node.nodeType === 1) {
				const el = node as VirtualElement;
				if (isFormControlTag(el.localName)) {
					let isImageInput = false;
					if (el.localName === 'input') {
						const rawType = el.getAttribute('type');
						isImageInput =
							rawType !== null &&
							rawType.length === 5 &&
							(rawType === 'image' ||
								((rawType.charCodeAt(0) | 32) === 105 &&
									rawType.toLowerCase() === 'image'));
					}
					if (!isImageInput && el.form === this) {
						out.push(el);
					}
				}
				const children = el._childNodes;
				for (let i = children.length - 1; i >= 0; i--) {
					stack.push(children[i]);
				}
			}
		}
		if (doc) {
			this._formElementsCache = out;
			this._formElementsVersion = version;
		}
		return out;
	}

	get elements(): VirtualHTMLFormControlsCollection {
		return (this._formElementsCollection ??=
			new VirtualHTMLFormControlsCollection(() => this._collectFormElements()));
	}

	requestSubmit(submitter?: VirtualElement | null): void {
		if (this.localName !== 'form') return;
		const ev = new VirtualEvent('submit', {
			bubbles: true,
			cancelable: true,
		});
		(ev as unknown as { submitter: VirtualElement | null }).submitter =
			submitter ?? null;
		this.dispatchEvent(ev);
	}

	get form(): VirtualElement | null {
		const formId = this.getAttribute('form');
		if (formId && this.isConnected && this._ownerDocument) {
			const target = this._ownerDocument.getElementById(formId);
			if (target && target.localName === 'form') return target;
		}
		let cur = this.parentElement;
		while (cur) {
			if (cur.localName === 'form') return cur;
			cur = cur.parentElement;
		}
		return null;
	}

	get classList(): VirtualTokenList {
		if (!this._classList) this._classList = new VirtualTokenList(this);
		return this._classList;
	}

	get style(): VirtualStyleDeclaration {
		if (!this._style) {
			this._style = createStyleProxy(this);
			const raw = this.attrs?.get('style');
			if (raw) this._style._syncFromAttribute(raw);
		}
		return this._style;
	}

	set style(value: string | null) {
		this.style.cssText =
			value === null || value === undefined ? '' : String(value);
	}

	get dataset(): Record<string, string> {
		if (!this._dataset) this._dataset = createDatasetProxy(this);
		return this._dataset;
	}

	private _attrNodes: Map<string, VirtualAttrNode> | null = null;
	private _attributesProxy: ReadonlyMap<string, string> | null = null;

	get _attrMap(): ReadonlyMap<string, string> {
		if (this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		return this.attrs ?? EMPTY_ATTRS_MAP;
	}

	get attributes(): ReadonlyMap<string, string> {
		if (this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		if (!this._attributesProxy) {
			this._attributesProxy = createAttributesProxy(this);
		}
		return this._attributesProxy;
	}

	hasAttributes(): boolean {
		if (this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		return this.attrs !== null && this.attrs.size > 0;
	}

	hasClass(token: string): boolean {
		const raw = this.attrs?.get('class');
		if (!raw || !token) return false;
		const tLen = token.length;
		const rLen = raw.length;
		if (tLen > rLen) return false;
		let idx = raw.indexOf(token);
		while (idx !== -1) {
			const beforeOk = idx === 0 || isAsciiSpace(raw.charCodeAt(idx - 1));
			const afterIdx = idx + tLen;
			const afterOk =
				afterIdx === rLen || isAsciiSpace(raw.charCodeAt(afterIdx));
			if (beforeOk && afterOk) return true;
			idx = raw.indexOf(token, idx + 1);
		}
		return false;
	}

	getAttribute(name: string): string | null {
		return this._getAttributeInternal(name);
	}

	getAttributeNode(name: string): VirtualAttrNode | null {
		const key = this._attrKey(name);
		const value = this._getAttributeInternal(key);
		if (value === null) return null;
		const cached = this._attrNodes?.get(key);
		if (cached && cached.ownerElement === this) return cached;
		let detachedValue = value;
		const node: VirtualAttrNode = {
			nodeType: 2 as const,
			name: key,
			nodeName: key,
			localName: key,
			get value(): string {
				if (this.ownerElement) {
					detachedValue = this.ownerElement._getAttributeInternal(key) ?? '';
				}
				return detachedValue;
			},
			set value(v: string) {
				const s = String(v);
				detachedValue = s;
				if (this.ownerElement) {
					this.ownerElement.setAttribute(key, s);
				}
			},
			get nodeValue(): string {
				return this.value;
			},
			set nodeValue(v: string) {
				this.value = v;
			},
			get textContent(): string {
				return this.value;
			},
			set textContent(v: string) {
				this.value = v;
			},
			specified: true as const,
			ownerElement: this,
			ownerDocument: this._ownerDocument,
		};
		if (!this._attrNodes) this._attrNodes = new Map();
		this._attrNodes.set(key, node);
		return node;
	}

	getAttributeNodeNS(
		namespace: string | null,
		localName: string,
	): VirtualAttrNode | null {
		const key = this._findAttrKeyNS(namespace, localName);
		if (key === null) return null;
		const cached = this._attrNodes?.get(key);
		if (cached && cached.ownerElement === this) return cached;
		const value = this._getAttributeInternal(key);
		if (value === null) return null;
		const ns = this._attrNamespaces?.get(key) ?? null;
		const colon = key.indexOf(':');
		const prefix = colon >= 0 ? key.slice(0, colon) : null;
		const local = colon >= 0 ? key.slice(colon + 1) : key;
		let detachedValue = value;
		const node: VirtualAttrNode = {
			nodeType: 2 as const,
			name: key,
			nodeName: key,
			localName: local,
			namespaceURI: ns,
			prefix,
			get value(): string {
				if (this.ownerElement) {
					detachedValue = this.ownerElement._getAttributeInternal(key) ?? '';
				}
				return detachedValue;
			},
			set value(v: string) {
				const s = String(v);
				detachedValue = s;
				if (this.ownerElement) {
					if (ns !== null) {
						this.ownerElement.setAttributeNS(ns, key, s);
					} else {
						this.ownerElement.setAttribute(key, s);
					}
				}
			},
			get nodeValue(): string {
				return this.value;
			},
			set nodeValue(v: string) {
				this.value = v;
			},
			get textContent(): string {
				return this.value;
			},
			set textContent(v: string) {
				this.value = v;
			},
			specified: true as const,
			ownerElement: this,
			ownerDocument: this._ownerDocument,
		};
		if (!this._attrNodes) this._attrNodes = new Map();
		this._attrNodes.set(key, node);
		return node;
	}

	private _attrKey(name: string): string {
		return this._namespaceURI === HTML_NS && !this._ownerDocument?._isXML
			? asciiLower(name)
			: name;
	}

	/** @internal */
	_getClassAttr(): string | undefined {
		return this.attrs?.get('class');
	}

	/** @internal */
	_getAttributeInternal(name: string): string | null {
		const key = this._attrKey(name);
		if (key === 'style' && this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		const val = this.attrs?.get(key);
		return val === undefined ? null : val;
	}

	hasAttribute(name: string): boolean {
		return this._hasAttributeInternal(name);
	}

	/** @internal */
	_hasRawAttr(key: string): boolean {
		return this.attrs ? this.attrs.has(key) : false;
	}

	/** @internal */
	_hasAttributeInternal(name: string): boolean {
		const key = this._attrKey(name);
		if (key === 'style' && this._style?._hasDirtyAttribute()) {
			return this._style.length > 0;
		}
		return this.attrs ? this.attrs.has(key) : false;
	}

	getAttributeNames(): string[] {
		if (this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		const attrs = this.attrs;
		if (!attrs || attrs.size === 0) return [];
		const out = new Array<string>(attrs.size);
		let idx = 0;
		for (const name of attrs.keys()) {
			out[idx++] = name;
		}
		return out;
	}

	/** @internal */
	_datasetKeys(): string[] {
		const attrs = this.attrs;
		if (!attrs) return [];
		const out: string[] = [];
		for (const name of attrs.keys()) {
			if (name.startsWith('data-')) out.push(kebabToCamel(name.slice(5)));
		}
		return out;
	}

	setAttribute(name: string, value: string): void {
		const attrName = typeof name === 'string' ? name : String(name);
		if (!isValidAttrName(attrName)) {
			throw createDOMException(
				`Failed to execute 'setAttribute' on 'Element': '${attrName}' is not a valid attribute name.`,
				'InvalidCharacterError',
			);
		}
		this._setAttributeInternal(attrName, value);
	}

	setAttributeNS(
		namespace: string | null | undefined,
		qualifiedName: string,
		value: string,
	): void {
		const { qname, localName } = validateAndExtractQName(
			'setAttributeNS',
			namespace,
			qualifiedName,
		);
		const nsVal = namespace ? String(namespace) : null;
		const existingKey = this._findAttrKeyNS(nsVal, localName);
		if (existingKey !== null) {
			this._setAttributeInternal(existingKey, value);
			return;
		}
		const storedKey = this._attrKey(qname);
		if (nsVal !== null || this._attrNamespaces !== null) {
			if (!this._attrNamespaces) {
				this._attrNamespaces = new Map();
			}
			this._attrNamespaces.set(storedKey, nsVal);
		}
		this._setAttributeInternal(qname, value);
	}

	/** @internal */
	_setAttributeInternal(name: string, value: string): void {
		if (typeof name !== 'string' || !name.trim()) return;
		const key = this._attrKey(name);
		if (key === 'style' && this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		const next = String(value);
		const prev = this.attrs?.get(key) ?? null;
		if (prev === next) {
			if (this._ownerDocument && this._ownerDocument._activeObserverCount > 0) {
				notifyObservers(this, {
					type: 'attributes',
					target: this,
					addedNodes: EMPTY_MUTATION_NODES,
					removedNodes: EMPTY_MUTATION_NODES,
					previousSibling: null,
					nextSibling: null,
					attributeName: key,
					attributeNamespace: null,
					oldValue: prev,
				});
			}
			return;
		}

		let attrs = this.attrs;
		if (!attrs) {
			attrs = new VirtualAttrMap();
			this.attrs = attrs;
		}
		attrs.set(key, next);
		this._ownStyleVer++;
		if (this._parentNode && this._nextSibling) {
			this._parentNode._childListVer++;
		}
		if (
			key.length > 2 &&
			(key.charCodeAt(0) | 32) === 111 &&
			(key.charCodeAt(1) | 32) === 110
		) {
			this._hasOnAttr = true;
			if (this._eventHandlers) {
				this._eventHandlers.delete(key.slice(2));
			}
		}
		if (key === 'id') {
			if (this._ownerDocument) this._ownerDocument._fragmentIdCacheVer++;
			if (this._isInLightDocument()) {
				this._ownerDocument?._updateIdIndex(this, prev, next);
			}
		}
		if (key === 'class' && this._ownerDocument) {
			if (this.isConnected) {
				this._ownerDocument._bumpClassCache(prev, next);
			} else if (prev !== next) {
				this._ownerDocument._detachedClassVersion++;
			}
		}
		if (this._ownerDocument && this._ownerDocument._attrQueryNames.size > 0) {
			if (this.isConnected) {
				this._ownerDocument._bumpAttrCache(key);
			} else if (this._ownerDocument._attrQueryNames.has(key)) {
				this._ownerDocument._detachedAttrVersion++;
			}
		}
		if (key === 'href' && this.localName === 'base' && this.isConnected) {
			this._ownerDocument?._markBaseElementDirty();
		}
		if (key === 'style') {
			if (this._style) {
				this._style._syncFromAttribute(next);
			} else {
				this._syncInlineGeometryFromRawStyle(next);
			}
		} else if (
			(key === 'width' || key === 'height') &&
			(this.localName === 'canvas' || this.localName === 'img')
		) {
			const g = (this._inlineGeom ??= {});
			const dim = parseAttrDimension(next);
			if (key === 'width') {
				g.attrWidth = dim;
				g.pendingAttrWidth = true;
			} else {
				g.attrHeight = dim;
				g.pendingAttrHeight = true;
			}
		}

		this._ownerDocument?._emitMutation({
			kind: 'setAttribute',
			nodeId: this.nodeId,
			name: key,
			value: next,
		});

		if (
			key === 'slot' &&
			this._parentNode instanceof VirtualElement &&
			this._parentNode._vdomShadowRoot
		) {
			if (prev !== null) {
				notifyShadowSlotsForName(this._parentNode._vdomShadowRoot, prev);
			}
			notifyShadowSlotsForName(this._parentNode._vdomShadowRoot, next);
		}
		if (key === 'name' && this.localName === 'slot') {
			const root = this.getRootNode();
			if (root instanceof VirtualShadowRoot) {
				scheduleSlotChangeEvent(this);
			}
		}

		this._ownerDocument?._onAttributeChanged(this, key, prev, next);
		if (this.isConnected) {
			this._ownerDocument?._onAdSlotCandidate?.(this);
		}

		if (
			this._ownerDocument &&
			this._ownerDocument._activeObserverCount > 0 &&
			!(key === 'style' && this._style?._isSyncingQuietObserver())
		) {
			notifyObservers(this, {
				type: 'attributes',
				target: this,
				addedNodes: EMPTY_MUTATION_NODES,
				removedNodes: EMPTY_MUTATION_NODES,
				previousSibling: null,
				nextSibling: null,
				attributeName: key,
				oldValue: prev,
			});
		}
	}

	removeAttribute(name: string): void {
		this._removeAttributeInternal(name);
	}

	/** @internal */
	_attrNamespaces: Map<string, string | null> | null = null;

	private _findAttrKeyNS(
		ns: string | null | undefined,
		localName: string,
	): string | null {
		if (!this.attrs || !localName) return null;
		const wantedNs = ns ? String(ns) : null;
		const key =
			this._namespaceURI === SVG_NS || this._namespaceURI === MATHML_NS
				? localName
				: localName.toLowerCase();
		if (wantedNs === null) {
			if (!this.attrs.has(key)) return null;
			const storedNs = this._attrNamespaces?.get(key) ?? null;
			return storedNs === null ? key : null;
		}
		if (!this._attrNamespaces) return null;
		for (const [attrKey, attrNs] of this._attrNamespaces) {
			if (attrNs !== wantedNs) continue;
			const colon = attrKey.indexOf(':');
			const attrLocal = colon >= 0 ? attrKey.slice(colon + 1) : attrKey;
			if (attrLocal === key && this.attrs.has(attrKey)) {
				return attrKey;
			}
		}
		return null;
	}

	getAttributeNS(namespace: string | null, localName: string): string | null {
		const key = this._findAttrKeyNS(namespace, String(localName));
		return key === null ? null : (this.attrs?.get(key) ?? null);
	}

	hasAttributeNS(namespace: string | null, localName: string): boolean {
		return this._findAttrKeyNS(namespace, String(localName)) !== null;
	}

	removeAttributeNS(namespace: string | null, localName: string): void {
		const key = this._findAttrKeyNS(namespace, String(localName));
		if (key !== null) {
			this._attrNamespaces?.delete(key);
			this._removeAttributeInternal(key);
		}
	}

	/** @internal */
	_removeAttributeInternal(name: string): void {
		if (typeof name !== 'string' || !name.trim()) return;
		const key = this._attrKey(name);
		this._attrNamespaces?.delete(key);
		if (key === 'style' && this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		if (!this.attrs) return;
		const prev = this.attrs.get(key);
		if (prev === undefined) return;
		if (key === 'popover' && this._popoverOpen) {
			this._forceHidePopover(true);
		}
		const attrNode = this._attrNodes?.get(key);
		if (attrNode) {
			void attrNode.value;
			attrNode.ownerElement = null;
			this._attrNodes!.delete(key);
		}
		this.attrs.delete(key);
		this._ownStyleVer++;
		if (this._parentNode && this._nextSibling) {
			this._parentNode._childListVer++;
		}
		if (
			key.length > 2 &&
			(key.charCodeAt(0) | 32) === 111 &&
			(key.charCodeAt(1) | 32) === 110
		) {
			this._hasOnAttr = true;
			if (this._eventHandlers) {
				this._eventHandlers.delete(key.slice(2));
			}
		}

		if (key === 'id') {
			if (this._ownerDocument) this._ownerDocument._fragmentIdCacheVer++;
			if (this._isInLightDocument()) {
				this._ownerDocument?._updateIdIndex(this, prev, null);
			}
		}
		if (key === 'class' && this._ownerDocument) {
			if (this.isConnected) {
				this._ownerDocument._bumpClassCache(prev, null);
			} else if (prev !== null) {
				this._ownerDocument._detachedClassVersion++;
			}
		}
		if (this._ownerDocument && this._ownerDocument._attrQueryNames.size > 0) {
			if (this.isConnected) {
				this._ownerDocument._bumpAttrCache(key);
			} else if (this._ownerDocument._attrQueryNames.has(key)) {
				this._ownerDocument._detachedAttrVersion++;
			}
		}
		if (key === 'href' && this.localName === 'base' && this.isConnected) {
			this._ownerDocument?._markBaseElementDirty();
		}
		if (key === 'style') {
			if (this._style) {
				this._style._syncFromAttribute(null);
			} else {
				this._syncInlineGeometryFromRawStyle(null);
			}
		} else if (
			(key === 'width' || key === 'height') &&
			(this.localName === 'canvas' || this.localName === 'img')
		) {
			const g = (this._inlineGeom ??= {});
			if (key === 'width') {
				g.attrWidth = undefined;
				g.pendingAttrWidth = true;
			} else {
				g.attrHeight = undefined;
				g.pendingAttrHeight = true;
			}
		}

		this._ownerDocument?._emitMutation({
			kind: 'removeAttribute',
			nodeId: this.nodeId,
			name: key,
		});

		if (
			key === 'slot' &&
			this._parentNode instanceof VirtualElement &&
			this._parentNode._vdomShadowRoot
		) {
			notifyShadowSlotsForName(this._parentNode._vdomShadowRoot, prev);
			notifyShadowSlotsForName(this._parentNode._vdomShadowRoot, '');
		}
		if (key === 'name' && this.localName === 'slot') {
			const root = this.getRootNode();
			if (root instanceof VirtualShadowRoot) {
				scheduleSlotChangeEvent(this);
			}
		}

		this._ownerDocument?._onAttributeChanged(this, key, prev, null);

		if (
			this._ownerDocument &&
			this._ownerDocument._activeObserverCount > 0 &&
			!(key === 'style' && this._style?._isSyncingQuietObserver())
		) {
			notifyObservers(this, {
				type: 'attributes',
				target: this,
				addedNodes: EMPTY_MUTATION_NODES,
				removedNodes: EMPTY_MUTATION_NODES,
				previousSibling: null,
				nextSibling: null,
				attributeName: key,
				oldValue: prev,
			});
		}
	}

	toggleAttribute(name: string, force?: boolean): boolean {
		const attrName = String(name);
		if (!isValidAttrName(attrName)) {
			throw createDOMException(
				`Failed to execute 'toggleAttribute' on 'Element': '${attrName}' is not a valid attribute name.`,
				'InvalidCharacterError',
			);
		}
		const has = this.hasAttribute(attrName);
		if (force !== undefined) {
			if (force) {
				if (!has) this.setAttribute(attrName, '');
				return true;
			}
			if (has) this.removeAttribute(attrName);
			return false;
		}
		if (has) {
			this.removeAttribute(attrName);
			return false;
		}
		this.setAttribute(attrName, '');
		return true;
	}

	setAttributeNode(
		attr: {
			name?: unknown;
			value?: unknown;
			ownerElement?: unknown;
			namespaceURI?: unknown;
			localName?: unknown;
		} | null,
	): VirtualAttrNode | null {
		if (!attr || typeof attr !== 'object' || typeof attr.name !== 'string') {
			throw new TypeError(
				"Failed to execute 'setAttributeNode' on 'Element': parameter 1 is not of type 'Attr'.",
			);
		}
		if (attr.ownerElement && attr.ownerElement !== this) {
			throw createDOMException(
				"Failed to execute 'setAttributeNode' on 'Element': The node provided is owned by another element.",
				'InUseAttributeError',
			);
		}
		const ns =
			typeof attr.namespaceURI === 'string' && attr.namespaceURI.length > 0
				? attr.namespaceURI
				: null;
		const key = this._attrKey(attr.name);
		if (this._attrNodes?.get(key) === (attr as unknown as VirtualAttrNode)) {
			return attr as unknown as VirtualAttrNode;
		}
		let existingKey: string | null = null;
		let oldAttr: VirtualAttrNode | null = null;
		if (ns !== null) {
			const colon = attr.name.indexOf(':');
			const localName =
				typeof attr.localName === 'string'
					? attr.localName
					: colon >= 0
						? attr.name.slice(colon + 1)
						: attr.name;
			existingKey = this._findAttrKeyNS(ns, localName);
			if (existingKey !== null) {
				oldAttr = this.getAttributeNode(existingKey);
			}
		} else {
			oldAttr = this.getAttributeNode(key);
		}
		if (oldAttr) {
			void oldAttr.value;
			oldAttr.ownerElement = null;
		}
		let detachedValue =
			attr.value === undefined || attr.value === null ? '' : String(attr.value);
		const storedKey = existingKey ?? key;
		if (ns !== null) {
			this.setAttributeNS(ns, attr.name, detachedValue);
		} else {
			this.setAttribute(key, detachedValue);
		}
		const target = attr as Record<string, unknown>;
		target.ownerElement = this;
		Object.defineProperty(target, 'value', {
			configurable: true,
			enumerable: true,
			get(this: { ownerElement?: VirtualElement | null }): string {
				if (this.ownerElement) {
					detachedValue =
						this.ownerElement._getAttributeInternal(storedKey) ?? '';
				}
				return detachedValue;
			},
			set(this: { ownerElement?: VirtualElement | null }, v: string) {
				const s = String(v);
				detachedValue = s;
				if (this.ownerElement) {
					if (ns !== null) {
						this.ownerElement.setAttributeNS(ns, storedKey, s);
					} else {
						this.ownerElement.setAttribute(storedKey, s);
					}
				}
			},
		});
		if (!this._attrNodes) this._attrNodes = new Map();
		this._attrNodes.set(storedKey, attr as unknown as VirtualAttrNode);
		return oldAttr;
	}

	setAttributeNodeNS(
		attr: {
			name?: unknown;
			value?: unknown;
			ownerElement?: unknown;
			namespaceURI?: unknown;
			localName?: unknown;
		} | null,
	): VirtualAttrNode | null {
		return this.setAttributeNode(attr);
	}

	removeAttributeNode<
		T extends { name?: unknown; value?: unknown; ownerElement?: unknown },
	>(attr: T | null): T {
		if (!attr || typeof attr !== 'object') {
			throw new TypeError(
				"Failed to execute 'removeAttributeNode' on 'Element': parameter 1 is not of type 'Attr'.",
			);
		}
		if (attr.ownerElement !== this) {
			throw createDOMException(
				"Failed to execute 'removeAttributeNode' on 'Element': The node provided is owned by another element.",
				'NotFoundError',
			);
		}
		// Read value once before detaching so a live Attr caches its last value.
		void attr.value;
		if (typeof attr.name === 'string') {
			const key = this._attrKey(attr.name);
			if (this._attrNodes?.get(key) === (attr as unknown as VirtualAttrNode)) {
				this._attrNodes.delete(key);
			}
			this.removeAttribute(attr.name);
		}
		attr.ownerElement = null;
		return attr;
	}

	private _childrenCache: VirtualElement[] | null = null;
	private _childrenCacheVer = -1;

	private _getChildrenCached(): VirtualElement[] {
		if (
			this._childrenCache !== null &&
			this._childrenCacheVer === this._childListVer
		) {
			return this._childrenCache;
		}
		const kids = this._childNodes;
		const out: VirtualElement[] = [];
		for (let i = 0; i < kids.length; i++) {
			const child = kids[i];
			if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
				out.push(child as VirtualElement);
			}
		}
		this._childrenCache = out;
		this._childrenCacheVer = this._childListVer;
		return out;
	}

	get children(): VirtualElement[] {
		return this._getChildrenCached();
	}

	get childElementCount(): number {
		return this._getChildrenCached().length;
	}

	get firstElementChild(): VirtualElement | null {
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get lastElementChild(): VirtualElement | null {
		for (let i = this.childNodes.length - 1; i >= 0; i--) {
			const child = this.childNodes[i];
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get previousElementSibling(): VirtualElement | null {
		let cur = this._prevSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._prevSibling;
		}
		return null;
	}

	get nextElementSibling(): VirtualElement | null {
		let cur = this._nextSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._nextSibling;
		}
		return null;
	}

	override get textContent(): string {
		return this._getTextContent();
	}

	override set textContent(value: string) {
		this._setTextContent(value === null || value === undefined ? '' : value);
	}

	/** @internal */
	override _getTextContent(): string {
		return collectText(this);
	}

	/** @internal */
	override _setTextContent(value: string): void {
		replaceWithText(this, value);
	}

	get innerText(): string {
		return collectText(this);
	}

	set innerText(value: string) {
		const text = value === null || value === undefined ? '' : String(value);
		const doc = this._ownerDocument;
		if (!doc || (!text.includes('\n') && !text.includes('\r'))) {
			replaceWithText(this, text);
			return;
		}
		this._removeAllChildren();
		let start = 0;
		const len = text.length;
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c === 13 || c === 10) {
				if (i > start) {
					this.appendChild(doc.createTextNode(text.slice(start, i)));
				}
				this.appendChild(doc.createElement('br'));
				if (c === 13 && i + 1 < len && text.charCodeAt(i + 1) === 10) {
					i++;
				}
				start = i + 1;
			}
		}
		if (start < len) {
			this.appendChild(doc.createTextNode(text.slice(start)));
		}
	}

	get innerHTML(): string {
		if (this.localName === 'template' && this.content) {
			return serializeChildren(this.content);
		}
		return serializeChildren(this);
	}

	getHTML(options?: VirtualGetHTMLOptions): string {
		if (this.localName === 'template' && this.content) {
			return serializeGetHTMLChildren(this.content, options);
		}
		return serializeGetHTMLChildren(this, options);
	}

	set innerHTML(html: string) {
		if (isRawtextInnerHtmlTag(this.tagName)) {
			this.textContent = html;
			return;
		}
		const str = html === null ? '' : String(html);
		if (this.localName === 'template' && this.content) {
			this.content._removeAllChildren();
			if (str === '') return;
			const tplDoc =
				this.content._ownerDocument ??
				this._ownerDocument!._getTemplateContentsOwnerDocument();
			const fragment = parseHTMLFragment(str, tplDoc);
			this.content.appendChild(fragment);
			return;
		}
		if (str === '') {
			this._removeAllChildren();
			return;
		}
		if (
			this.namespaceURI === HTML_NS &&
			!str.includes('<') &&
			!str.includes('&') &&
			!str.includes('\r')
		) {
			this.textContent = str;
			return;
		}
		this._removeAllChildren();
		const ctxNs =
			this.localName === 'foreignobject' ? HTML_NS : this.namespaceURI;
		const doc = this._ownerDocument!;
		let fragment: VirtualDocumentFragment;
		if (this.isConnected) {
			const prevSkip = doc._skipDetachedRegister;
			doc._skipDetachedRegister = true;
			try {
				fragment = parseHTMLFragment(str, doc, ctxNs, undefined, true);
			} finally {
				doc._skipDetachedRegister = prevSkip;
			}
		} else {
			fragment = parseHTMLFragment(str, doc, ctxNs);
		}
		this.appendChild(fragment);
	}

	setHTMLUnsafe(html: string): void {
		if (isRawtextInnerHtmlTag(this.tagName)) {
			this.textContent = html;
			return;
		}
		if (this.localName === 'template' && this.content) {
			this.content._removeAllChildren();
			const tplDoc =
				this.content._ownerDocument ??
				this._ownerDocument!._getTemplateContentsOwnerDocument();
			const fragment = parseHTMLFragment(html, tplDoc);
			this.content.appendChild(fragment);
			return;
		}
		this._removeAllChildren();
		const ctxNs =
			this.localName === 'foreignobject' ? HTML_NS : this.namespaceURI;
		const doc = this._ownerDocument!;
		let fragment: VirtualDocumentFragment;
		if (this.isConnected) {
			const prevSkip = doc._skipDetachedRegister;
			doc._skipDetachedRegister = true;
			try {
				fragment = parseHTMLFragment(html, doc, ctxNs, this, true);
			} finally {
				doc._skipDetachedRegister = prevSkip;
			}
		} else {
			fragment = parseHTMLFragment(html, doc, ctxNs, this);
		}
		this.appendChild(fragment);
	}

	get outerHTML(): string {
		return serializeNode(this);
	}

	set outerHTML(html: string) {
		if (!this.parentNode) return;
		if (this.parentNode.nodeType === NODE_TYPE.DOCUMENT_NODE) {
			throw createDOMException(
				"Failed to set the 'outerHTML' property on 'Element': This element's parent is of type '#document', so it cannot be modified.",
				'NoModificationAllowedError',
			);
		}
		const ctxEl =
			this.parentNode instanceof VirtualElement ? this.parentNode : null;
		const ctxNs = ctxEl
			? ctxEl.localName === 'foreignobject'
				? HTML_NS
				: ctxEl.namespaceURI
			: null;
		const fragment = parseHTMLFragment(html, this._ownerDocument!, ctxNs);
		this.parentNode.insertBefore(fragment, this);
		this.parentNode.removeChild(this);
	}

	insertAdjacentHTML(position: string, html: string): void {
		const rawPos = String(position);
		const pos =
			rawPos === 'beforebegin' ||
			rawPos === 'afterbegin' ||
			rawPos === 'beforeend' ||
			rawPos === 'afterend'
				? rawPos
				: rawPos.toLowerCase();
		const markup = String(html);
		if (pos === 'beforebegin' || pos === 'afterend') {
			if (
				!this.parentNode ||
				this.parentNode.nodeType === NODE_TYPE.DOCUMENT_NODE
			) {
				throw createDOMException(
					`Failed to execute 'insertAdjacentHTML' on 'Element': The element has no parent.`,
					'NoModificationAllowedError',
				);
			}
			if (markup === '') return;
			const ctxEl =
				this.parentNode instanceof VirtualElement ? this.parentNode : null;
			const ctxNs = ctxEl
				? ctxEl.localName === 'foreignobject'
					? HTML_NS
					: ctxEl.namespaceURI
				: null;
			this.parentNode.insertBefore(
				parseHTMLFragment(markup, this._ownerDocument!, ctxNs),
				pos === 'beforebegin' ? this : this.nextSibling,
			);
			return;
		}
		if (pos === 'afterbegin' || pos === 'beforeend') {
			if (markup === '') return;
			const ctxNs =
				this.localName === 'foreignobject' ? HTML_NS : this.namespaceURI;
			this.insertBefore(
				parseHTMLFragment(markup, this._ownerDocument!, ctxNs),
				pos === 'afterbegin' ? this.firstChild : null,
			);
			return;
		}
		throw createDOMException(
			`Failed to execute 'insertAdjacentHTML': The value provided ('${rawPos}') is not one of 'beforebegin', 'afterbegin', 'beforeend', or 'afterend'.`,
			'SyntaxError',
		);
	}

	insertAdjacentElement(
		position: string,
		element: VirtualElement,
	): VirtualElement | null {
		const rawPos = String(position);
		const pos =
			rawPos === 'beforebegin' ||
			rawPos === 'afterbegin' ||
			rawPos === 'beforeend' ||
			rawPos === 'afterend'
				? rawPos
				: rawPos.toLowerCase();
		if (
			!element ||
			typeof element !== 'object' ||
			element.nodeType !== NODE_TYPE.ELEMENT_NODE
		) {
			throw new TypeError(
				"Failed to execute 'insertAdjacentElement' on 'Element': parameter 2 is not of type 'Element'.",
			);
		}
		if (pos === 'beforebegin') {
			if (!this.parentNode) return null;
			return this.parentNode.insertBefore(element, this);
		}
		if (pos === 'afterbegin') {
			return this.insertBefore(element, this.firstChild);
		}
		if (pos === 'beforeend') {
			return this.appendChild(element);
		}
		if (pos === 'afterend') {
			if (!this.parentNode) return null;
			return this.parentNode.insertBefore(element, this.nextSibling);
		}
		throw createDOMException(
			`Failed to execute 'insertAdjacentElement': The value provided ('${rawPos}') is not one of 'beforebegin', 'afterbegin', 'beforeend', or 'afterend'.`,
			'SyntaxError',
		);
	}

	insertAdjacentText(position: string, text: string): void {
		const rawPos = String(position);
		const pos =
			rawPos === 'beforebegin' ||
			rawPos === 'afterbegin' ||
			rawPos === 'beforeend' ||
			rawPos === 'afterend'
				? rawPos
				: rawPos.toLowerCase();
		const doc = this._ownerDocument!;
		if (pos === 'beforebegin') {
			if (!this.parentNode) return;
			this.parentNode.insertBefore(doc.createTextNode(String(text)), this);
			return;
		}
		if (pos === 'afterbegin') {
			this.insertBefore(doc.createTextNode(String(text)), this.firstChild);
			return;
		}
		if (pos === 'beforeend') {
			this.appendChild(doc.createTextNode(String(text)));
			return;
		}
		if (pos === 'afterend') {
			if (!this.parentNode) return;
			this.parentNode.insertBefore(
				doc.createTextNode(String(text)),
				this.nextSibling,
			);
			return;
		}
		throw createDOMException(
			`Failed to execute 'insertAdjacentText': The value provided ('${rawPos}') is not one of 'beforebegin', 'afterbegin', 'beforeend', or 'afterend'.`,
			'SyntaxError',
		);
	}

	matches(selector: string): boolean {
		return matchesParsedList(this, parseSelectorList(selector), this);
	}

	closest(selector: string): VirtualElement | null {
		const parsed = parseSelectorList(selector);
		if (matchesParsedList(this, parsed, this)) return this;
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (matchesParsedList(cur, parsed, this)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	getElementsByClassName(classNames: string): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByClassNameIn(this, classNames),
			(d) =>
				this.isConnected
					? d._classCacheVersion
					: d._classCacheVersion +
						d._detachedChildVersion +
						d._detachedClassVersion,
		);
	}

	getElementsByTagName(tagName: string): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByTagNameIn(this, tagName),
			(d) =>
				this.isConnected
					? d._tagCacheVersion
					: d._tagCacheVersion + d._detachedChildVersion,
		);
	}

	getElementsByTagNameNS(
		namespaceURI: string | null,
		localName: string,
	): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByTagNameNSIn(this, namespaceURI, localName),
			(d) =>
				this.isConnected
					? d._tagCacheVersion
					: d._tagCacheVersion + d._detachedChildVersion,
		);
	}

	/** @internal */
	_onInlineStylePropChange(prop: string, value: string): void {
		if (
			prop !== 'width' &&
			prop !== 'height' &&
			prop !== 'left' &&
			prop !== 'top' &&
			prop !== 'display'
		) {
			return;
		}
		const g = (this._inlineGeom ??= {});
		if (prop === 'width') {
			g.width = parseCssLengthPx(value, true);
			g.pendingWidth = true;
		} else if (prop === 'height') {
			g.height = parseCssLengthPx(value, true);
			g.pendingHeight = true;
		} else if (prop === 'left') {
			g.left = parseCssLengthPx(value, false);
			g.pendingLeft = true;
		} else if (prop === 'top') {
			g.top = parseCssLengthPx(value, false);
			g.pendingTop = true;
		} else if (prop === 'display') {
			const nextDisplayNone = isDisplayNone(value);
			if (g.displayNone && !nextDisplayNone) {
				g.pendingDisplayShow = true;
			}
			g.displayNone = nextDisplayNone;
		}
	}

	/** @internal */
	_syncInlineGeometryFromStyleMap(
		props: ReadonlyMap<string, StylePropertyEntry>,
	): void {
		const g = (this._inlineGeom ??= {});
		const nextW = parseCssLengthPx(props.get('width')?.value, true);
		const nextH = parseCssLengthPx(props.get('height')?.value, true);
		const nextL = parseCssLengthPx(props.get('left')?.value, false);
		const nextT = parseCssLengthPx(props.get('top')?.value, false);
		const nextDisplayNone = isDisplayNone(props.get('display')?.value ?? '');
		if (nextW !== g.width) g.pendingWidth = true;
		if (nextH !== g.height) g.pendingHeight = true;
		if (nextL !== g.left) g.pendingLeft = true;
		if (nextT !== g.top) g.pendingTop = true;
		g.width = nextW;
		g.height = nextH;
		g.left = nextL;
		g.top = nextT;
		if (g.displayNone && !nextDisplayNone) {
			g.pendingDisplayShow = true;
		}
		g.displayNone = nextDisplayNone;
	}

	/** @internal */
	_syncInlineGeometryFromRawStyle(raw: string | null): void {
		if (!raw) {
			if (this._inlineGeom) {
				if (this._inlineGeom.width !== undefined) {
					this._inlineGeom.pendingWidth = true;
				}
				if (this._inlineGeom.height !== undefined) {
					this._inlineGeom.pendingHeight = true;
				}
				if (this._inlineGeom.left !== undefined) {
					this._inlineGeom.pendingLeft = true;
				}
				if (this._inlineGeom.top !== undefined) {
					this._inlineGeom.pendingTop = true;
				}
				this._inlineGeom.width = undefined;
				this._inlineGeom.height = undefined;
				this._inlineGeom.left = undefined;
				this._inlineGeom.top = undefined;
				if (this._inlineGeom.displayNone) {
					this._inlineGeom.pendingDisplayShow = true;
				}
				this._inlineGeom.displayNone = false;
			}
			return;
		}
		let rawW: string | undefined;
		let rawH: string | undefined;
		let rawL: string | undefined;
		let rawT: string | undefined;
		let rawDisplay: string | undefined;
		for (const part of splitCssDeclarations(raw)) {
			const colon = part.indexOf(':');
			if (colon < 0) continue;
			const rawName = part.slice(0, colon).trim();
			if (rawName.length === 0 || rawName.startsWith('--')) continue;
			const name = rawName.toLowerCase();
			if (
				name !== 'width' &&
				name !== 'height' &&
				name !== 'left' &&
				name !== 'top' &&
				name !== 'display'
			) {
				continue;
			}
			let val = part.slice(colon + 1).trim();
			if (!val) continue;
			if (val.includes('!')) {
				val = stripCssImportant(val).value;
			}
			if (name === 'width') rawW = val;
			else if (name === 'height') rawH = val;
			else if (name === 'left') rawL = val;
			else if (name === 'top') rawT = val;
			else rawDisplay = val;
		}
		const g = (this._inlineGeom ??= {});
		const nextW = parseCssLengthPx(rawW, true);
		const nextH = parseCssLengthPx(rawH, true);
		const nextL = parseCssLengthPx(rawL, false);
		const nextT = parseCssLengthPx(rawT, false);
		const nextDisplayNone =
			rawDisplay !== undefined && isDisplayNone(rawDisplay);
		if (nextW !== g.width) g.pendingWidth = true;
		if (nextH !== g.height) g.pendingHeight = true;
		if (nextL !== g.left) g.pendingLeft = true;
		if (nextT !== g.top) g.pendingTop = true;
		g.width = nextW;
		g.height = nextH;
		g.left = nextL;
		g.top = nextT;
		if (g.displayNone && !nextDisplayNone) {
			g.pendingDisplayShow = true;
		}
		g.displayNone = nextDisplayNone;
	}

	/** @internal */
	_syncHostScroll(scrollLeft: number, scrollTop: number): void {
		this._liveScrollLeft =
			Number.isFinite(scrollLeft) && scrollLeft > 0 ? scrollLeft : 0;
		this._liveScrollTop =
			Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
		this._liveScrollLeftDirty = false;
		this._liveScrollTopDirty = false;
	}

	/** @internal */
	_setScrollLocal(scrollLeft: number, scrollTop: number): void {
		this._liveScrollLeft =
			Number.isFinite(scrollLeft) && scrollLeft > 0 ? scrollLeft : 0;
		this._liveScrollTop =
			Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
		this._liveScrollLeftDirty = true;
		this._liveScrollTopDirty = true;
	}

	/** @internal */
	get _isScrollTopDirty(): boolean {
		return this._liveScrollTopDirty;
	}

	/** @internal */
	get _isScrollLeftDirty(): boolean {
		return this._liveScrollLeftDirty;
	}

	/** @internal */
	_clearPendingSameTickGeometry(): void {
		if (!this._inlineGeom) return;
		this._inlineGeom.pendingWidth = false;
		this._inlineGeom.pendingHeight = false;
		this._inlineGeom.pendingLeft = false;
		this._inlineGeom.pendingTop = false;
		this._inlineGeom.pendingAttrWidth = false;
		this._inlineGeom.pendingAttrHeight = false;
		this._inlineGeom.pendingDisplayShow = false;
	}

	/** @internal */
	_hasPendingDisplayShowInTree(): boolean {
		if (this._inlineGeom?.pendingDisplayShow) return true;
		let cur = this.parentElement;
		while (cur) {
			if (cur._inlineGeom?.pendingDisplayShow) return true;
			cur = cur.parentElement;
		}
		return false;
	}

	/** @internal */
	_isHiddenInTree(): boolean {
		if (this._inlineGeom?.displayNone || this.attrs?.has('hidden')) {
			return true;
		}
		let p = this._parentNode;
		while (p && p.nodeType === NODE_TYPE.ELEMENT_NODE) {
			const cur = p as VirtualElement;
			if (cur._inlineGeom?.displayNone || cur.attrs?.has('hidden')) {
				return true;
			}
			p = cur._parentNode;
		}
		return false;
	}

	/**
	 * Estimate viewport fill for shallow flex-grow / full-viewport root layout
	 * containers (e.g. map or app shells like `<body class="h-100 d-flex">` ->
	 * `<div id="content" class="d-flex flex-grow-1">` -> `<div id="map" class="flex-grow-1">`)
	 * before host LAYOUT_SYNC arrives so scripts that size on DOMContentLoaded
	 * (such as Leaflet fitBounds) do not compute zoom 0 from a 0x0 box.
	 */
	private _isViewportFillFlexContainer(): boolean {
		const tag = this.localName;
		if (
			tag !== 'div' &&
			tag !== 'main' &&
			tag !== 'section' &&
			tag !== 'article' &&
			tag !== 'aside' &&
			tag !== 'figure'
		) {
			return false;
		}
		const hiddenRe = /(?:^|\s)(?:d-none|hidden)(?=\s|$)/;
		const flexContainerRe =
			/(?:^|\s)(?:d-flex|flex|d-inline-flex|inline-flex)(?=\s|$)/;
		const flexGrowRe =
			/(?:^|\s)(?:flex-grow-1|flex-fill|flex-1|grow|flex-grow)(?=\s|$)/;
		const fullHeightRe =
			/(?:^|\s)(?:h-100|h-full|h-screen|vh-100|min-vh-100|min-h-screen)(?=\s|$)/;
		const fullWidthRe = /(?:^|\s)(?:w-100|w-full|w-screen|vw-100)(?=\s|$)/;
		const viewportHeightRe =
			/(?:^|\s)(?:h-screen|vh-100|min-vh-100|min-h-screen)(?=\s|$)/;

		const hasCls = (el: VirtualElement, re: RegExp): boolean => {
			const cls = el.getAttribute('class');
			return cls !== null && cls.length > 0 && re.test(cls);
		};
		const isInlineFlex = (el: VirtualElement): boolean => {
			const raw = el.style.getPropertyValue('display');
			if (raw.length < 4) return false;
			if (raw === 'flex' || raw === 'inline-flex') return true;
			if (
				raw === 'block' ||
				raw === 'none' ||
				raw === 'inline' ||
				raw === 'inline-block' ||
				raw === 'grid'
			) {
				return false;
			}
			let s = 0;
			let e = raw.length;
			while (s < e) {
				const c = raw.charCodeAt(s);
				if (c > 127) {
					const d = raw.trim().toLowerCase();
					return d === 'flex' || d === 'inline-flex';
				}
				if (c > 32) break;
				s++;
			}
			while (e > s) {
				const c = raw.charCodeAt(e - 1);
				if (c > 127) {
					const d = raw.trim().toLowerCase();
					return d === 'flex' || d === 'inline-flex';
				}
				if (c > 32) break;
				e--;
			}
			const len = e - s;
			if (len === 4) {
				return (
					(raw.charCodeAt(s) | 32) === 102 &&
					(raw.charCodeAt(s + 1) | 32) === 108 &&
					(raw.charCodeAt(s + 2) | 32) === 101 &&
					(raw.charCodeAt(s + 3) | 32) === 120
				);
			}
			if (len === 11) {
				return (
					(raw.charCodeAt(s) | 32) === 105 &&
					(raw.charCodeAt(s + 1) | 32) === 110 &&
					(raw.charCodeAt(s + 2) | 32) === 108 &&
					(raw.charCodeAt(s + 3) | 32) === 105 &&
					(raw.charCodeAt(s + 4) | 32) === 110 &&
					(raw.charCodeAt(s + 5) | 32) === 101 &&
					raw.charCodeAt(s + 6) === 45 &&
					(raw.charCodeAt(s + 7) | 32) === 102 &&
					(raw.charCodeAt(s + 8) | 32) === 108 &&
					(raw.charCodeAt(s + 9) | 32) === 101 &&
					(raw.charCodeAt(s + 10) | 32) === 120
				);
			}
			return false;
		};
		const isInlineFlexGrow = (el: VirtualElement): boolean => {
			const fg = el.style.getPropertyValue('flex-grow').trim();
			if (fg && Number.parseFloat(fg) > 0) return true;
			const fl = el.style.getPropertyValue('flex').trim();
			if (fl && Number.parseFloat(fl) > 0) return true;
			return false;
		};
		const isInlineFullH = (el: VirtualElement): boolean => {
			const rawH = el.style.getPropertyValue('height');
			if (rawH.length >= 4) {
				if (rawH === '100%' || rawH === '100vh' || rawH === '100dvh') {
					return true;
				}
				const c0 = rawH.charCodeAt(0);
				if (c0 === 49 || c0 <= 32 || c0 > 127) {
					const h = rawH.trim().toLowerCase();
					if (h === '100%' || h === '100vh' || h === '100dvh') return true;
				}
			}
			const rawMh = el.style.getPropertyValue('min-height');
			if (rawMh.length >= 4) {
				if (rawMh === '100%' || rawMh === '100vh' || rawMh === '100dvh') {
					return true;
				}
				const c0 = rawMh.charCodeAt(0);
				if (c0 === 49 || c0 <= 32 || c0 > 127) {
					const mh = rawMh.trim().toLowerCase();
					if (mh === '100%' || mh === '100vh' || mh === '100dvh') return true;
				}
			}
			return false;
		};
		const isInlineFullW = (el: VirtualElement): boolean => {
			const rawW = el.style.getPropertyValue('width');
			if (rawW.length < 4) return false;
			if (rawW === '100%' || rawW === '100vw' || rawW === '100dvw') return true;
			const c0 = rawW.charCodeAt(0);
			if (c0 !== 49 && c0 > 32 && c0 <= 127) return false;
			const w = rawW.trim().toLowerCase();
			return w === '100%' || w === '100vw' || w === '100dvw';
		};
		const isInlineViewportH = (el: VirtualElement): boolean => {
			const rawH = el.style.getPropertyValue('height');
			if (rawH.length >= 5) {
				if (rawH === '100vh' || rawH === '100dvh') return true;
				const c0 = rawH.charCodeAt(0);
				if (c0 === 49 || c0 <= 32 || c0 > 127) {
					const h = rawH.trim().toLowerCase();
					if (h === '100vh' || h === '100dvh') return true;
				}
			}
			const rawMh = el.style.getPropertyValue('min-height');
			if (rawMh.length >= 5) {
				if (rawMh === '100vh' || rawMh === '100dvh') return true;
				const c0 = rawMh.charCodeAt(0);
				if (c0 === 49 || c0 <= 32 || c0 > 127) {
					const mh = rawMh.trim().toLowerCase();
					if (mh === '100vh' || mh === '100dvh') return true;
				}
			}
			return false;
		};

		if (hasCls(this, hiddenRe)) return false;

		const selfFlexGrow = hasCls(this, flexGrowRe) || isInlineFlexGrow(this);
		const selfFullBox =
			(hasCls(this, fullHeightRe) || isInlineFullH(this)) &&
			(hasCls(this, fullWidthRe) || isInlineFullW(this));
		if (!selfFlexGrow && !selfFullBox) return false;

		const parent = this.parentElement;
		if (!parent) return false;
		if (selfFlexGrow && !selfFullBox) {
			if (!hasCls(parent, flexContainerRe) && !isInlineFlex(parent)) {
				return false;
			}
		}

		const selfHasViewportH =
			hasCls(this, viewportHeightRe) || isInlineViewportH(this);

		let cur: VirtualElement | null = parent;
		for (let depth = 0; cur && depth < 4; depth++) {
			if (hasCls(cur, hiddenRe)) return false;
			if (cur.localName === 'body') {
				if (selfHasViewportH) return true;
				if (
					hasCls(cur, flexContainerRe) ||
					hasCls(cur, fullHeightRe) ||
					isInlineFlex(cur) ||
					isInlineFullH(cur)
				) {
					return true;
				}
				const html = cur.parentElement;
				if (
					html &&
					html.localName === 'html' &&
					(hasCls(html, fullHeightRe) || isInlineFullH(html))
				) {
					return true;
				}
				return false;
			}
			if (
				!hasCls(cur, flexContainerRe) &&
				!hasCls(cur, flexGrowRe) &&
				!hasCls(cur, fullHeightRe) &&
				!isInlineFlex(cur) &&
				!isInlineFlexGrow(cur) &&
				!isInlineFullH(cur)
			) {
				return false;
			}
			cur = cur.parentElement;
		}
		return false;
	}

	/** @internal */
	_applySameTickGeometry(
		base: VirtualGeometryMetrics | null,
	): VirtualGeometryMetrics | null {
		if (this._isHiddenInTree()) {
			return {
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				top: 0,
				left: 0,
				right: 0,
				bottom: 0,
				clientWidth: 0,
				clientHeight: 0,
				scrollWidth: 0,
				scrollHeight: 0,
				offsetWidth: 0,
				offsetHeight: 0,
				offsetTop: 0,
				offsetLeft: 0,
			};
		}
		const g = this._inlineGeom;
		const isMediaDim = this.localName === 'canvas' || this.localName === 'img';
		const defaultAttrW =
			this.localName === 'canvas' && this.isConnected ? 300 : 0;
		const defaultAttrH =
			this.localName === 'canvas' && this.isConnected ? 150 : 0;

		if (base) {
			const baseHasSize =
				(base.offsetWidth ?? base.width) > 0 ||
				(base.offsetHeight ?? base.height) > 0;
			if (baseHasSize) {
				if (this._inlineGeom) {
					this._inlineGeom.lastVisibleGeom = base;
				} else {
					this._inlineGeom = { lastVisibleGeom: base };
				}
			}
			const pendingDisplayShow =
				!baseHasSize && this._hasPendingDisplayShowInTree();
			let changed = false;
			let width = base.width;
			let height = base.height;
			let x = base.x;
			let y = base.y;
			let offsetWidth = base.offsetWidth ?? base.width;
			let offsetHeight = base.offsetHeight ?? base.height;
			let clientWidth = base.clientWidth ?? base.width;
			let clientHeight = base.clientHeight ?? base.height;
			let scrollWidth = base.scrollWidth ?? base.width;
			let scrollHeight = base.scrollHeight ?? base.height;
			let offsetTop = base.offsetTop ?? base.top ?? base.y;
			let offsetLeft = base.offsetLeft ?? base.left ?? base.x;

			if (pendingDisplayShow && g?.lastVisibleGeom) {
				const prev = g.lastVisibleGeom;
				if (g.width === undefined) {
					width = prev.width;
					offsetWidth = prev.offsetWidth ?? prev.width;
					clientWidth = prev.clientWidth ?? prev.width;
					scrollWidth = prev.scrollWidth ?? prev.width;
					changed = true;
				}
				if (g.height === undefined) {
					height = prev.height;
					offsetHeight = prev.offsetHeight ?? prev.height;
					clientHeight = prev.clientHeight ?? prev.height;
					scrollHeight = prev.scrollHeight ?? prev.height;
					changed = true;
				}
			}

			if (g?.pendingWidth || pendingDisplayShow) {
				if (g?.width !== undefined) {
					width = g.width;
					offsetWidth = g.width;
					clientWidth = g.width;
					changed = true;
				} else if (isMediaDim && g?.pendingWidth) {
					const fallbackW = g.attrWidth ?? defaultAttrW;
					width = fallbackW;
					offsetWidth = fallbackW;
					clientWidth = fallbackW;
					changed = true;
				}
			} else if (isMediaDim && g?.pendingAttrWidth && g.width === undefined) {
				const attrW = g.attrWidth ?? defaultAttrW;
				width = attrW;
				offsetWidth = attrW;
				clientWidth = attrW;
				changed = true;
			}

			if (g?.pendingHeight || pendingDisplayShow) {
				if (g?.height !== undefined) {
					height = g.height;
					offsetHeight = g.height;
					clientHeight = g.height;
					changed = true;
				} else if (isMediaDim && g?.pendingHeight) {
					const fallbackH = g.attrHeight ?? defaultAttrH;
					height = fallbackH;
					offsetHeight = fallbackH;
					clientHeight = fallbackH;
					changed = true;
				}
			} else if (isMediaDim && g?.pendingAttrHeight && g.height === undefined) {
				const attrH = g.attrHeight ?? defaultAttrH;
				height = attrH;
				offsetHeight = attrH;
				clientHeight = attrH;
				changed = true;
			}

			if (g?.pendingLeft && g.left !== undefined) {
				let nextX = g.left;
				const rawPos = this.style.getPropertyValue('position');
				if (
					rawPos.length >= 8 &&
					rawPos !== 'relative' &&
					(rawPos === 'absolute' ||
						(rawPos.length === 8
							? (rawPos.charCodeAt(0) | 32) === 97 &&
								rawPos.toLowerCase() === 'absolute'
							: rawPos.trim().toLowerCase() === 'absolute')) &&
					(this.parentNode === this._ownerDocument?.body ||
						this.parentNode === this._ownerDocument?.documentElement)
				) {
					const win = this._ownerDocument?._windowObject as
						{ scrollX?: number } | null | undefined;
					if (
						typeof win?.scrollX === 'number' &&
						Number.isFinite(win.scrollX)
					) {
						nextX = g.left - win.scrollX;
					}
				}
				x = nextX;
				offsetLeft = g.left;
				changed = true;
			}
			if (g?.pendingTop && g.top !== undefined) {
				let nextY = g.top;
				const rawPos = this.style.getPropertyValue('position');
				if (
					rawPos.length >= 8 &&
					rawPos !== 'relative' &&
					(rawPos === 'absolute' ||
						(rawPos.length === 8
							? (rawPos.charCodeAt(0) | 32) === 97 &&
								rawPos.toLowerCase() === 'absolute'
							: rawPos.trim().toLowerCase() === 'absolute')) &&
					(this.parentNode === this._ownerDocument?.body ||
						this.parentNode === this._ownerDocument?.documentElement)
				) {
					const win = this._ownerDocument?._windowObject as
						{ scrollY?: number } | null | undefined;
					if (
						typeof win?.scrollY === 'number' &&
						Number.isFinite(win.scrollY)
					) {
						nextY = g.top - win.scrollY;
					}
				}
				y = nextY;
				offsetTop = g.top;
				changed = true;
			}
			if (!changed) return base;
			return {
				...base,
				x,
				y,
				width,
				height,
				top: y,
				left: x,
				right: x + width,
				bottom: y + height,
				offsetWidth,
				offsetHeight,
				clientWidth,
				clientHeight,
				scrollWidth,
				scrollHeight,
				offsetTop,
				offsetLeft,
			};
		}

		const width = g?.width ?? (isMediaDim ? (g?.attrWidth ?? defaultAttrW) : 0);
		const height =
			g?.height ?? (isMediaDim ? (g?.attrHeight ?? defaultAttrH) : 0);
		const left = g?.left ?? 0;
		const top = g?.top ?? 0;
		const hasExplicit =
			g?.width !== undefined ||
			g?.height !== undefined ||
			g?.left !== undefined ||
			g?.top !== undefined ||
			(isMediaDim &&
				(g?.attrWidth !== undefined ||
					g?.attrHeight !== undefined ||
					(this.localName === 'canvas' && this.isConnected)));
		if (!hasExplicit) {
			if (
				this.isConnected &&
				(this.localName === 'html' ||
					this.localName === 'body' ||
					this._isViewportFillFlexContainer())
			) {
				const frameViewport = this._readFrameElementViewportGeometry();
				if (frameViewport) {
					const fw = frameViewport.width;
					const fh = frameViewport.height;
					if (fw > 0 || fh > 0) {
						return {
							x: 0,
							y: 0,
							width: fw,
							height: fh,
							top: 0,
							left: 0,
							right: fw,
							bottom: fh,
							offsetWidth: fw,
							offsetHeight: fh,
							clientWidth: fw,
							clientHeight: fh,
							offsetTop: 0,
							offsetLeft: 0,
							scrollWidth: fw,
							scrollHeight: fh,
						};
					}
					return null;
				}
				const win = this._ownerDocument?._windowObject as
					{ innerWidth?: number; innerHeight?: number } | null | undefined;
				const vw =
					typeof win?.innerWidth === 'number' && win.innerWidth > 0
						? win.innerWidth
						: 0;
				const vh =
					typeof win?.innerHeight === 'number' && win.innerHeight > 0
						? win.innerHeight
						: 0;
				if (vw > 0 || vh > 0) {
					return {
						x: 0,
						y: 0,
						width: vw,
						height: vh,
						top: 0,
						left: 0,
						right: vw,
						bottom: vh,
						offsetWidth: vw,
						offsetHeight: vh,
						clientWidth: vw,
						clientHeight: vh,
						offsetTop: 0,
						offsetLeft: 0,
						scrollWidth: vw,
						scrollHeight: vh,
					};
				}
			}
			// Fallback for newly inserted block containers (e.g. Slick carousel
			// .slick-list on nasa.gov) measured synchronously before host layout
			// sync when syncLayout is null.
			const selfDisp =
				this.isConnected &&
				this._ownerDocument?._hasGeometryReader &&
				isBlockGeomFallbackTag(this.localName)
					? this.style.getPropertyValue('display')
					: null;
			if (selfDisp !== null && selfDisp !== 'none' && selfDisp !== 'inline') {
				let anc: VirtualElement | null = this.parentElement;
				let depth = 0;
				let fallbackW = 0;
				while (anc && depth < 8) {
					const disp = anc.style.getPropertyValue('display');
					if (disp === 'none' || disp === 'inline') {
						fallbackW = 0;
						break;
					}
					const ag =
						this._ownerDocument?._readMeasuredGeometry(anc.nodeId) ?? null;
					if (typeof ag?.width === 'number' && ag.width > 0) {
						fallbackW = ag.width;
						break;
					}
					if (anc.localName === 'body' || anc.localName === 'html') {
						break;
					}
					anc = anc.parentElement;
					depth += 1;
				}
				if (fallbackW > 0) {
					return {
						x: 0,
						y: 0,
						width: fallbackW,
						height: 0,
						top: 0,
						left: 0,
						right: fallbackW,
						bottom: 0,
						offsetWidth: fallbackW,
						offsetHeight: 0,
						clientWidth: fallbackW,
						clientHeight: 0,
						offsetTop: 0,
						offsetLeft: 0,
						scrollWidth: fallbackW,
						scrollHeight: 0,
					};
				}
			}
			if (
				this._ownerDocument &&
				this._inlineGeom === null &&
				this.localName !== 'html' &&
				this.localName !== 'body'
			) {
				this._zeroGeomVer = this._ownerDocument._layoutMutationVersion;
			}
			return null;
		}
		return {
			x: left,
			y: top,
			width,
			height,
			top,
			left,
			right: left + width,
			bottom: top + height,
			offsetWidth: width,
			offsetHeight: height,
			clientWidth: width,
			clientHeight: height,
			offsetTop: top,
			offsetLeft: left,
			scrollWidth: width,
			scrollHeight: height,
		};
	}

	getBoundingClientRect(): VirtualDOMRect {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		const x = geom?.x ?? 0;
		const y = geom?.y ?? 0;
		const width = geom?.width ?? 0;
		const height = geom?.height ?? 0;
		const top = geom?.top ?? y;
		const left = geom?.left ?? x;
		const right = geom?.right ?? left + width;
		const bottom = geom?.bottom ?? top + height;
		return {
			x,
			y,
			width,
			height,
			top,
			left,
			right,
			bottom,
		};
	}

	get offsetWidth(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		return Math.round(geom?.offsetWidth ?? geom?.width ?? 0);
	}

	get offsetHeight(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		return Math.round(geom?.offsetHeight ?? geom?.height ?? 0);
	}

	/**
	 * For an in-worker `about:blank` / `srcdoc` iframe `contentDocument` (which
	 * has no host `ViewportHost` geometry of its own), resolve the viewport box
	 * from its parent document's `frameElement` geometry so resize-sensor
	 * iframes (e.g. Piano `containerService`, `element-resize-detector`) read
	 * the real container dimensions instead of the fallback `1280x720` window.
	 */
	private _readFrameElementViewportGeometry(): {
		width: number;
		height: number;
	} | null {
		const win = this._ownerDocument?._windowObject as
			| {
					frameElement?: {
						nodeId?: number;
						ownerDocument?: {
							_readGeometry?: (nodeId: number) => {
								clientWidth?: number;
								clientHeight?: number;
								width?: number;
								height?: number;
							} | null;
						} | null;
					} | null;
			  }
			| null
			| undefined;
		const frameEl = win?.frameElement;
		if (
			!frameEl ||
			typeof frameEl.nodeId !== 'number' ||
			typeof frameEl.ownerDocument?._readGeometry !== 'function'
		) {
			return null;
		}
		const frameGeom = frameEl.ownerDocument._readGeometry(frameEl.nodeId);
		if (!frameGeom) return { width: 0, height: 0 };
		const width = Math.max(0, frameGeom.clientWidth ?? frameGeom.width ?? 0);
		const height = Math.max(0, frameGeom.clientHeight ?? frameGeom.height ?? 0);
		return { width, height };
	}

	get clientWidth(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		if (this === this._ownerDocument?.documentElement) {
			if (typeof geom?.clientWidth === 'number' && geom.clientWidth > 0) {
				return Math.round(geom.clientWidth);
			}
			if (!geom) {
				const frameViewport = this._readFrameElementViewportGeometry();
				if (frameViewport) {
					return Math.round(frameViewport.width);
				}
			}
			const win = this._ownerDocument?._windowObject as
				{ innerWidth?: number } | null | undefined;
			if (typeof win?.innerWidth === 'number' && win.innerWidth > 0) {
				return Math.round(win.innerWidth);
			}
		}
		return Math.round(geom?.clientWidth ?? geom?.width ?? 0);
	}

	get clientHeight(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		if (this === this._ownerDocument?.documentElement) {
			if (typeof geom?.clientHeight === 'number' && geom.clientHeight > 0) {
				return Math.round(geom.clientHeight);
			}
			if (!geom) {
				const frameViewport = this._readFrameElementViewportGeometry();
				if (frameViewport) {
					return Math.round(frameViewport.height);
				}
			}
			const win = this._ownerDocument?._windowObject as
				{ innerHeight?: number } | null | undefined;
			if (typeof win?.innerHeight === 'number' && win.innerHeight > 0) {
				return Math.round(win.innerHeight);
			}
		}
		return Math.round(geom?.clientHeight ?? geom?.height ?? 0);
	}

	get offsetTop(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		return Math.round(geom?.offsetTop ?? geom?.top ?? geom?.y ?? 0);
	}

	get offsetLeft(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		return Math.round(geom?.offsetLeft ?? geom?.left ?? geom?.x ?? 0);
	}

	get scrollWidth(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		if (!geom && this === this._ownerDocument?.documentElement) {
			const frameViewport = this._readFrameElementViewportGeometry();
			if (frameViewport) {
				return Math.round(frameViewport.width);
			}
		}
		return Math.round(geom?.scrollWidth ?? geom?.width ?? 0);
	}

	get scrollHeight(): number {
		const geom = this._ownerDocument?._readGeometry(this.nodeId);
		if (!geom && this === this._ownerDocument?.documentElement) {
			const frameViewport = this._readFrameElementViewportGeometry();
			if (frameViewport) {
				return Math.round(frameViewport.height);
			}
		}
		return Math.round(geom?.scrollHeight ?? geom?.height ?? 0);
	}

	get scrollTop(): number {
		if (!this._liveScrollTopDirty) {
			const geom = this._ownerDocument?._readGeometry(this.nodeId);
			if (geom && typeof geom.scrollTop === 'number') {
				return geom.scrollTop;
			}
		}
		return this._liveScrollTop;
	}

	private _queueProgrammaticScrollEvent(): void {
		if (this._scrollEventQueued) return;
		const doc = this._ownerDocument;
		if (!doc || doc.isDisposed) return;
		this._scrollEventQueued = true;
		queueMicrotask(() => {
			this._scrollEventQueued = false;
			const curDoc = this._ownerDocument;
			if (!curDoc || curDoc.isDisposed || !this.isConnected) return;
			const isRoot = this === curDoc.documentElement || this === curDoc.body;
			const target: VirtualNode = isRoot ? curDoc : this;
			target.dispatchEvent(
				new VirtualEvent('scroll', { bubbles: isRoot, cancelable: false }),
			);
		});
	}

	set scrollTop(value: number) {
		const n = Number(value);
		const next = Number.isFinite(n) && n > 0 ? n : 0;
		const prev = this.scrollTop;
		this._liveScrollTop = next;
		this._liveScrollTopDirty = true;
		const doc = this._ownerDocument;
		if (doc && !doc.isDisposed) {
			if (this === doc.body && doc.documentElement) {
				doc.documentElement._liveScrollTop = next;
				doc.documentElement._liveScrollTopDirty = true;
			}
			doc._onScrollTo?.(this.nodeId, undefined, next);
			if (next !== prev) {
				doc._layoutMutationVersion++;
				this._queueProgrammaticScrollEvent();
			}
		}
	}

	get scrollLeft(): number {
		if (!this._liveScrollLeftDirty) {
			const geom = this._ownerDocument?._readGeometry(this.nodeId);
			if (geom && typeof geom.scrollLeft === 'number') {
				return geom.scrollLeft;
			}
		}
		return this._liveScrollLeft;
	}

	set scrollLeft(value: number) {
		const n = Number(value);
		const next = Number.isFinite(n) && n > 0 ? n : 0;
		const prev = this.scrollLeft;
		this._liveScrollLeft = next;
		this._liveScrollLeftDirty = true;
		const doc = this._ownerDocument;
		if (doc && !doc.isDisposed) {
			if (this === doc.body && doc.documentElement) {
				doc.documentElement._liveScrollLeft = next;
				doc.documentElement._liveScrollLeftDirty = true;
			}
			doc._onScrollTo?.(this.nodeId, next, undefined);
			if (next !== prev) {
				doc._layoutMutationVersion++;
				this._queueProgrammaticScrollEvent();
			}
		}
	}

	animate(
		keyframes: Record<string, unknown>[] | Record<string, unknown> | null,
		options?: number | VirtualKeyframeEffectOptions,
	): VirtualAnimation {
		const effect = new VirtualKeyframeEffect(this, keyframes, options);
		const anim = new VirtualAnimation(
			effect,
			this._ownerDocument?.timeline ?? null,
		);
		if (typeof options === 'object' && options) {
			const id = options.id;
			if (typeof id === 'string') {
				anim.id = id;
			}
		}
		if (!this._animations) this._animations = [];
		this._animations.push(anim);
		anim.play();
		return anim;
	}

	private _collectAnimations(subtree: boolean, out: VirtualAnimation[]): void {
		const anims = this._animations;
		if (anims) {
			for (let i = 0; i < anims.length; i++) {
				const a = anims[i];
				if (a.playState !== 'idle') out.push(a);
			}
		}
		if (subtree) {
			const children = this._childNodes;
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				if (child instanceof VirtualElement) {
					child._collectAnimations(true, out);
				}
			}
		}
	}

	getAnimations(options?: { subtree?: boolean }): VirtualAnimation[] {
		const out: VirtualAnimation[] = [];
		this._collectAnimations(!!options?.subtree, out);
		return out;
	}

	cloneNode(deep = false): VirtualElement {
		const ownerDoc = this._getOwningDocument()!;
		if (!deep) {
			return ownerDoc._withDeferredUpgrades(() =>
				this._cloneNodeInternal(false),
			);
		}
		ownerDoc._inHtmlParseDepth++;
		try {
			return ownerDoc._withDeferredUpgrades(() =>
				this._cloneNodeInternal(true),
			);
		} finally {
			ownerDoc._inHtmlParseDepth--;
			if (ownerDoc._inHtmlParseDepth === 0) {
				ownerDoc._flushPendingDetachedNodes();
			}
		}
	}

	/** @internal */
	override _cloneNodeInternal(deep = false): VirtualElement {
		const ownerDoc = this._getOwningDocument()!;
		const ns = this._namespaceURI;
		const clone =
			ns && ns !== 'http://www.w3.org/1999/xhtml'
				? ownerDoc.createElementNS(ns, this.localName)
				: ownerDoc.createElement(this.localName);
		if (this._style?._hasDirtyAttribute()) {
			this._style._flushToAttribute();
		}
		if (this.attrs && this.attrs.size > 0) {
			if (!ownerDoc.mutationSink && !clone.localName.includes('-')) {
				const copied = new Map(this.attrs);
				clone.attrs = copied;
				if (this._hasOnAttr) clone._hasOnAttr = true;
				clone._ownStyleVer++;
				const styleVal = copied.get('style');
				if (styleVal !== undefined) {
					clone._syncInlineGeometryFromRawStyle(styleVal);
				}
				if (clone.localName === 'canvas' || clone.localName === 'img') {
					const w = copied.get('width');
					const h = copied.get('height');
					if (w !== undefined || h !== undefined) {
						const g = (clone._inlineGeom ??= {});
						if (w !== undefined) {
							g.attrWidth = parseAttrDimension(w);
							g.pendingAttrWidth = true;
						}
						if (h !== undefined) {
							g.attrHeight = parseAttrDimension(h);
							g.pendingAttrHeight = true;
						}
					}
				}
			} else {
				for (const [k, v] of this.attrs) {
					clone._setAttributeInternal(k, v);
				}
			}
			if (this._attrNamespaces && this._attrNamespaces.size > 0) {
				clone._attrNamespaces = new Map(this._attrNamespaces);
			}
		}
		clone._liveValue = this._liveValue;
		clone._liveValueDirty = this._liveValueDirty;
		clone._liveChecked = this._liveChecked;
		clone._liveCheckedDirty = this._liveCheckedDirty;
		clone._liveSelected = this._liveSelected;
		clone._liveSelectedDirty = this._liveSelectedDirty;
		clone._liveSelectedIndexExplicit = this._liveSelectedIndexExplicit;
		if (deep) {
			if (this._vdomShadowRoot?.clonable) {
				const clonedSr = clone.attachShadow({
					mode: this._vdomShadowRoot.mode,
					delegatesFocus: this._vdomShadowRoot.delegatesFocus,
					slotAssignment: this._vdomShadowRoot.slotAssignment,
					clonable: true,
					serializable: this._vdomShadowRoot.serializable,
					_declarative: this._vdomShadowRoot._declarative,
				});
				const srKids = this._vdomShadowRoot._childNodes;
				if (srKids.length > 0) {
					const srChildren = clonedSr._ensureChildNodes();
					let srPrev: VirtualNode | null = null;
					for (let i = 0; i < srKids.length; i++) {
						const srChild = srKids[i]._cloneNodeInternal(true);
						srChild._parentNode = clonedSr;
						srChild._prevSibling = srPrev;
						srChild._nextSibling = null;
						srChild._childIndex = i;
						if (srPrev) srPrev._nextSibling = srChild;
						srChildren.push(srChild);
						srPrev = srChild;
					}
					clonedSr._childListVer++;
					clonedSr._ownStyleVer++;
				}
			}
			if (this.localName === 'template' && this.content && clone.content) {
				const tplDoc = clone.content._ownerDocument;
				const tplKids = this.content._childNodes;
				for (let i = 0; i < tplKids.length; i++) {
					const child = tplKids[i];
					clone.content._insertBeforeInternal(
						tplDoc
							? tplDoc._importNodeInternal(child, true)
							: child._cloneNodeInternal(true),
						null,
					);
				}
			} else {
				const kids = this._childNodes;
				if (kids.length > 0) {
					const prevSkip = ownerDoc._skipDetachedRegister;
					ownerDoc._skipDetachedRegister = true;
					try {
						const children = clone._ensureChildNodes();
						let prev: VirtualNode | null = null;
						for (let i = 0; i < kids.length; i++) {
							const child = kids[i]._cloneNodeInternal(true);
							child._parentNode = clone;
							child._prevSibling = prev;
							child._nextSibling = null;
							child._childIndex = i;
							if (prev) prev._nextSibling = child;
							children.push(child);
							prev = child;
						}
						clone._childListVer++;
						clone._ownStyleVer++;
					} finally {
						ownerDoc._skipDetachedRegister = prevSkip;
					}
				}
			}
		}
		return clone;
	}

	/** @internal */
	_popoverOpen = false;
	/** @internal */
	_popoverInvoker: VirtualElement | null = null;
	private _capturedPointers: Set<number> | null = null;

	get popover(): 'auto' | 'manual' | null {
		if (!this.attrs?.has('popover')) return null;
		const attr = this.getAttribute('popover') ?? '';
		if (attr === '' || attr === 'auto') return 'auto';
		if (attr === 'manual') return 'manual';
		const raw = attr.toLowerCase();
		if (raw === 'auto') return 'auto';
		return 'manual';
	}

	set popover(value: string | null) {
		if (value === null || value === undefined) {
			if (this._popoverOpen) {
				this._forceHidePopover(true);
			}
			this.removeAttribute('popover');
			return;
		}
		const prevState = this.popover;
		this.setAttribute('popover', String(value));
		const nextState = this.popover;
		if (this._popoverOpen && prevState !== nextState) {
			this._forceHidePopover(true);
		}
	}

	showPopover(options?: { source?: VirtualElement | null }): void {
		const state = this.popover;
		if (state === null) {
			throw createDOMException(
				"Failed to execute 'showPopover' on 'HTMLElement': Not supported on elements that are not popovers.",
				'NotSupportedError',
			);
		}
		if (!this.isConnected) {
			throw createDOMException(
				"Failed to execute 'showPopover' on 'HTMLElement': Invalid on disconnected popover elements.",
				'InvalidStateError',
			);
		}
		if (this._popoverOpen) return;

		const rawSource =
			options && typeof options === 'object' ? options.source : undefined;
		const source = rawSource instanceof VirtualElement ? rawSource : null;
		const doc = this._ownerDocument;
		if (state === 'auto' && doc) {
			hideAllAutoPopovers(doc, this, source);
		}

		const beforeEv = new VirtualToggleEvent('beforetoggle', {
			bubbles: false,
			cancelable: true,
			oldState: 'closed',
			newState: 'open',
		});
		if (!this.dispatchEvent(beforeEv)) return;
		if (!this.isConnected || this.popover === null || this._popoverOpen) return;

		this._popoverOpen = true;
		this._popoverInvoker = source;
		this._invalidateStyleState();
		if (state === 'auto' && doc) {
			let stack = docAutoPopoverStacks.get(doc);
			if (!stack) {
				stack = [];
				docAutoPopoverStacks.set(doc, stack);
			}
			const idx = stack.indexOf(this);
			if (idx >= 0) stack.splice(idx, 1);
			stack.push(this);
		}
		if (doc) {
			docPopoverHooks.get(doc)?.(this, true);
		}

		this.dispatchEvent(
			new VirtualToggleEvent('toggle', {
				bubbles: false,
				cancelable: false,
				oldState: 'closed',
				newState: 'open',
			}),
		);
	}

	hidePopover(): void {
		if (this.popover === null) {
			throw createDOMException(
				"Failed to execute 'hidePopover' on 'HTMLElement': Not supported on elements that are not popovers.",
				'NotSupportedError',
			);
		}
		if (!this._popoverOpen) {
			throw createDOMException(
				"Failed to execute 'hidePopover' on 'HTMLElement': Invalid on popover elements that aren't already showing.",
				'InvalidStateError',
			);
		}
		this._forceHidePopover(true);
	}

	/** @internal */
	_forceHidePopover(fireEvents: boolean): void {
		if (!this._popoverOpen) return;
		const doc = this._ownerDocument;
		const stack = doc ? docAutoPopoverStacks.get(doc) : undefined;
		if (stack) {
			const idx = stack.indexOf(this);
			if (idx >= 0) {
				// Hide any nested auto popovers stacked above this one first.
				for (let i = stack.length - 1; i > idx; i--) {
					const above = stack[i];
					if (above && above !== this) {
						above._forceHidePopover(fireEvents);
					}
				}
			}
		}

		if (fireEvents) {
			this.dispatchEvent(
				new VirtualToggleEvent('beforetoggle', {
					bubbles: false,
					cancelable: false,
					oldState: 'open',
					newState: 'closed',
				}),
			);
		}

		this._popoverOpen = false;
		this._popoverInvoker = null;
		this._invalidateStyleState();
		if (stack) {
			const idx = stack.indexOf(this);
			if (idx >= 0) stack.splice(idx, 1);
		}
		if (doc) {
			docPopoverHooks.get(doc)?.(this, false);
		}

		if (fireEvents) {
			this.dispatchEvent(
				new VirtualToggleEvent('toggle', {
					bubbles: false,
					cancelable: false,
					oldState: 'open',
					newState: 'closed',
				}),
			);
		}
	}

	togglePopover(
		options?: boolean | { force?: boolean; source?: VirtualElement | null },
	): boolean {
		if (this.popover === null) {
			throw createDOMException(
				"Failed to execute 'togglePopover' on 'HTMLElement': Not supported on elements that are not popovers.",
				'NotSupportedError',
			);
		}
		let force: boolean | undefined;
		let source: VirtualElement | null = null;
		if (typeof options === 'boolean') {
			force = options;
		} else if (options && typeof options === 'object') {
			const rawForce = options.force;
			if (rawForce !== undefined) force = Boolean(rawForce);
			const rawSource = options.source;
			if (rawSource instanceof VirtualElement) source = rawSource;
		}
		const shouldShow = force !== undefined ? force : !this._popoverOpen;
		if (shouldShow) {
			this.showPopover(source ? { source } : undefined);
		} else if (this._popoverOpen) {
			this.hidePopover();
		}
		return this._popoverOpen;
	}

	setPointerCapture(pointerId: number): void {
		const id = Math.trunc(Number(pointerId));
		const doc = this._ownerDocument;
		const prev = doc?._pointerCaptureTargets.get(id) ?? null;
		if (prev && prev !== this) {
			prev.releasePointerCapture(id);
		}
		if (!this._capturedPointers) {
			this._capturedPointers = new Set();
		}
		const alreadyCaptured = this._capturedPointers.has(id);
		this._capturedPointers.add(id);
		doc?._pointerCaptureTargets.set(id, this);
		if (!alreadyCaptured) {
			if (doc?._onSetPointerCapture) {
				doc._onSetPointerCapture(this, id);
			} else {
				const ev = new VirtualEvent('gotpointercapture', {
					bubbles: true,
					cancelable: false,
					composed: true,
				});
				Object.defineProperty(ev, 'pointerId', { value: id, enumerable: true });
				this.dispatchEvent(ev);
			}
		}
	}

	releasePointerCapture(pointerId: number): void {
		const id = Math.trunc(Number(pointerId));
		if (!this._capturedPointers?.has(id)) return;
		this._capturedPointers.delete(id);
		const doc = this._ownerDocument;
		if (doc?._pointerCaptureTargets.get(id) === this) {
			doc._pointerCaptureTargets.delete(id);
		}
		if (doc?._onReleasePointerCapture) {
			doc._onReleasePointerCapture(this, id);
		} else {
			const ev = new VirtualEvent('lostpointercapture', {
				bubbles: true,
				cancelable: false,
				composed: true,
			});
			Object.defineProperty(ev, 'pointerId', { value: id, enumerable: true });
			this.dispatchEvent(ev);
		}
	}

	hasPointerCapture(pointerId: number): boolean {
		return Boolean(this._capturedPointers?.has(Math.trunc(Number(pointerId))));
	}

	private _isHiddenForCheckVisibility(
		isOrigin: boolean,
		checkOpacity: boolean,
		checkVis: boolean,
		checkContentVisAuto: boolean,
	): boolean {
		const attrs = this.attrs;
		if (attrs) {
			const hv = attrs.get('hidden');
			if (
				hv !== undefined &&
				(hv.length !== 11 ||
					(hv !== 'until-found' &&
						!(
							(hv.charCodeAt(0) | 32) === 117 &&
							(hv.charCodeAt(1) | 32) === 110 &&
							(hv.charCodeAt(2) | 32) === 116 &&
							(hv.charCodeAt(3) | 32) === 105 &&
							(hv.charCodeAt(4) | 32) === 108 &&
							hv.charCodeAt(5) === 45 &&
							(hv.charCodeAt(6) | 32) === 102 &&
							(hv.charCodeAt(7) | 32) === 111 &&
							(hv.charCodeAt(8) | 32) === 117 &&
							(hv.charCodeAt(9) | 32) === 110 &&
							(hv.charCodeAt(10) | 32) === 100
						)))
			) {
				return true;
			}
			if (this.localName === 'dialog' && !attrs.has('open')) {
				return true;
			}
			if (attrs.has('popover') && !this._popoverOpen) {
				return true;
			}
		} else if (this.localName === 'dialog') {
			return true;
		}
		const elStyle = this._style;
		const rawStyle = elStyle ? undefined : attrs?.get('style');
		if (elStyle) {
			if (isDisplayNone(elStyle.getPropertyValue('display'))) {
				return true;
			}
			const cv = elStyle
				.getPropertyValue('content-visibility')
				.trim()
				.toLowerCase();
			if (cv === 'hidden') return true;
			if (checkContentVisAuto && !isOrigin && cv === 'auto') return true;
			if (checkOpacity) {
				const rawOp = elStyle.getPropertyValue('opacity');
				if (rawOp.length > 0) {
					if (rawOp === '0') return true;
					const op = rawOp.trim();
					if (op !== '' && Number(op) === 0) return true;
				}
			}
			if (checkVis) {
				const rawVis = elStyle.getPropertyValue('visibility');
				if (rawVis.length >= 6) {
					if (rawVis === 'hidden' || rawVis === 'collapse') return true;
					const vis = rawVis.trim().toLowerCase();
					if (vis === 'hidden' || vis === 'collapse') return true;
				}
			}
		} else if (rawStyle) {
			const rawLen = rawStyle.length;
			if (rawLen >= 9) {
				const lowerRaw = rawStyle.toLowerCase();
				if (rawLen >= 12 && readRawStyleProp(lowerRaw, 'display') === 'none')
					return true;
				if (rawLen >= 23) {
					const cv = readRawStyleProp(lowerRaw, 'content-visibility');
					if (cv === 'hidden') return true;
					if (checkContentVisAuto && !isOrigin && cv === 'auto') return true;
				}
				if (checkOpacity) {
					const op = readRawStyleProp(lowerRaw, 'opacity');
					if (op !== '' && Number(op) === 0) return true;
				}
				if (checkVis && rawLen >= 17) {
					const vis = readRawStyleProp(lowerRaw, 'visibility');
					if (vis === 'hidden' || vis === 'collapse') return true;
				}
			}
		}
		return false;
	}

	checkVisibility(options?: {
		checkOpacity?: boolean;
		checkVisibilityCSS?: boolean;
		opacityProperty?: boolean;
		visibilityProperty?: boolean;
		contentVisibilityAuto?: boolean;
	}): boolean {
		if (!this._connected) return false;
		const checkOpacity = Boolean(
			options?.checkOpacity || options?.opacityProperty,
		);
		const checkVis = Boolean(
			options?.checkVisibilityCSS || options?.visibilityProperty,
		);
		const checkContentVisAuto = Boolean(options?.contentVisibilityAuto);

		if (
			this._isHiddenForCheckVisibility(
				true,
				checkOpacity,
				checkVis,
				checkContentVisAuto,
			)
		) {
			return false;
		}
		let p = this._parentNode;
		while (p && p.nodeType === NODE_TYPE.ELEMENT_NODE) {
			const cur = p as VirtualElement;
			if (
				cur._isHiddenForCheckVisibility(
					false,
					checkOpacity,
					checkVis,
					checkContentVisAuto,
				)
			) {
				return false;
			}
			p = cur._parentNode;
		}
		return true;
	}

	/** @internal */
	override _onDefaultEventAction(event: VirtualEvent): void {
		const doc = this._ownerDocument;
		if (event.type === 'click') {
			const nextParentEl = (el: VirtualElement): VirtualElement | null =>
				el._parentNode instanceof VirtualShadowRoot
					? el._parentNode.host
					: el.parentElement;
			// 1. Native <summary> inside <details> toggle
			let summaryEl: VirtualElement | null =
				this.localName === 'summary' ? this : nextParentEl(this);
			while (summaryEl && summaryEl.localName !== 'summary') {
				summaryEl = nextParentEl(summaryEl);
			}
			if (
				summaryEl &&
				summaryEl.parentElement &&
				summaryEl.parentElement.localName === 'details'
			) {
				const detailsEl = summaryEl.parentElement;
				// Only the first <summary> child of <details> toggles it per HTML spec.
				let firstSummary: VirtualElement | null = null;
				for (const ch of detailsEl.children) {
					if (ch.localName === 'summary') {
						firstSummary = ch;
						break;
					}
				}
				if (firstSummary === summaryEl) {
					const detailsRec = detailsEl as unknown as { open?: boolean };
					if (typeof detailsRec.open === 'boolean') {
						detailsRec.open = !detailsRec.open;
					} else if (detailsEl.hasAttribute('open')) {
						detailsEl.removeAttribute('open');
					} else {
						detailsEl.setAttribute('open', '');
					}
				}
			}

			// 2. Popover invoker button/input (popovertarget / popovertargetaction)
			let invokedPopover: VirtualElement | null = null;
			let invoker: VirtualElement | null =
				this.localName === 'button' || this.localName === 'input'
					? this
					: nextParentEl(this);
			while (invoker) {
				if (invoker.localName === 'button' || invoker.localName === 'input') {
					break;
				}
				invoker = nextParentEl(invoker);
			}
			if (invoker && !invoker.hasAttribute('disabled')) {
				const invokerRec = invoker as unknown as {
					popoverTargetElement?: VirtualElement | null;
					popoverTargetAction?: string;
				};
				let popTarget: VirtualElement | null = null;
				if (invokerRec.popoverTargetElement instanceof VirtualElement) {
					popTarget = invokerRec.popoverTargetElement;
				} else {
					const targetId = invoker.getAttribute('popovertarget');
					if (targetId) {
						const root = invoker.getRootNode();
						if (root instanceof VirtualDocument) {
							popTarget = root.getElementById(targetId);
						} else if (root instanceof VirtualShadowRoot) {
							popTarget = root.getElementById(targetId);
						} else if (doc) {
							popTarget = doc.getElementById(targetId);
						}
					}
				}
				if (popTarget && popTarget.popover !== null && popTarget.isConnected) {
					invokedPopover = popTarget;
					const action = (
						invoker.getAttribute('popovertargetaction') ??
						invokerRec.popoverTargetAction ??
						'toggle'
					)
						.trim()
						.toLowerCase();
					if (action === 'show') {
						popTarget.showPopover({ source: invoker });
					} else if (action === 'hide') {
						popTarget.hidePopover();
					} else {
						popTarget.togglePopover({ source: invoker });
					}
				}
			}

			// 3. Light-dismiss open 'auto' popovers on click outside
			if (doc) {
				const downSnap = docPointerDownPopovers.get(doc) ?? null;
				docPointerDownPopovers.delete(doc);
				hideAllAutoPopovers(doc, this, invokedPopover, downSnap);
			}
		} else if (
			event.type === 'keydown' &&
			(event as { key?: string }).key === 'Escape' &&
			doc
		) {
			if (hideTopAutoPopover(doc)) return;
			const topDialog = getTopOpenModalDialog(doc);
			if (topDialog) {
				const cancelEv = new VirtualEvent('cancel', {
					bubbles: false,
					cancelable: true,
				});
				if (topDialog.dispatchEvent(cancelEv)) {
					const closeFn = (topDialog as unknown as { close?: () => void })
						.close;
					if (typeof closeFn === 'function') {
						closeFn.call(topDialog);
					} else {
						topDialog.removeAttribute('open');
					}
				}
			}
		}
	}
}

Object.assign(VirtualNode.prototype, {
	_parentNode: null,
	_childNodes: EMPTY_CHILD_NODES,
	_observers: null,
	_prevSibling: null,
	_nextSibling: null,
	_childIndex: -1,
	_ownStyleVer: 0,
	_childListVer: 0,
	_needsHostRecreate: false,
	_hostChildSynced: false,
	_connected: false,
	_detachedTracked: false,
});

Object.assign(VirtualElement.prototype, {
	nodeType: NODE_TYPE.ELEMENT_NODE,
	_vdomShadowRoot: null,
	_isCustomElementDefined: false,
	_hasOnAttr: false,
	attrs: null,
	_classList: null,
	_svgClassName: null,
	_style: null,
	_dataset: null,
	_liveValue: '',
	_liveValueDirty: false,
	_liveChecked: false,
	_liveCheckedDirty: false,
	_liveSelected: false,
	_liveSelectedDirty: false,
	_liveSelectedIndexExplicit: false,
	_liveScrollTop: 0,
	_liveScrollLeft: 0,
	_liveScrollTopDirty: false,
	_liveScrollLeftDirty: false,
	_scrollEventQueued: false,
	_animations: null,
	_inlineGeom: null,
	_zeroGeomVer: -1,
});

export interface VirtualDocumentOptions {
	url?: string;
}

const CLASS_CACHE_PREV_SET = new Set<string>();
const CLASS_CACHE_NEXT_SET = new Set<string>();
const CLASS_CACHE_CHANGED_SET = new Set<string>();

function isAsciiClassWs(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function hasClassTokenInString(str: string | null, token: string): boolean {
	if (!str) return false;
	const tLen = token.length;
	if (tLen === 0) return false;
	const sLen = str.length;
	let pos = 0;
	while (pos <= sLen - tLen) {
		const idx = str.indexOf(token, pos);
		if (idx === -1) return false;
		const beforeOk = idx === 0 || isAsciiClassWs(str.charCodeAt(idx - 1));
		const afterIdx = idx + tLen;
		const afterOk =
			afterIdx === sLen || isAsciiClassWs(str.charCodeAt(afterIdx));
		if (beforeOk && afterOk) return true;
		pos = idx + 1;
	}
	return false;
}

function addClassTokensToSet(str: string | null, out: Set<string>): void {
	if (!str) return;
	const len = str.length;
	let start = -1;
	for (let i = 0; i < len; i++) {
		if (isAsciiClassWs(str.charCodeAt(i))) {
			if (start !== -1) {
				out.add(str.slice(start, i));
				start = -1;
			}
		} else if (start === -1) {
			start = i;
		}
	}
	if (start !== -1) out.add(str.slice(start));
}

export class VirtualDocument extends VirtualNode {
	readonly nodeType = NODE_TYPE.DOCUMENT_NODE;
	readonly nodeName = '#document';
	url: string;
	origin: string;
	readyState: 'loading' | 'interactive' | 'complete' = 'complete';
	readonly characterSet = 'UTF-8';
	readonly compatMode: 'CSS1Compat' | 'BackCompat' = 'CSS1Compat';
	/** @internal */
	_isXML = false;
	private _adoptedStyleSheets: unknown[] = [];

	get adoptedStyleSheets(): unknown[] {
		return this._adoptedStyleSheets;
	}

	set adoptedStyleSheets(value: Iterable<unknown>) {
		const next = Array.isArray(value)
			? [...value]
			: value &&
				  typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function'
				? Array.from(value as Iterable<unknown>)
				: [];
		this._adoptedStyleSheets.length = 0;
		for (let i = 0; i < next.length; i++) {
			this._adoptedStyleSheets.push(next[i]);
		}
	}

	private nextNodeId = 1;
	private _timeline: VirtualDocumentTimeline | null = null;
	private readonly idIndex = new Map<string, VirtualElement[]>();
	private readonly nodesById = new Map<number, VirtualNode>();
	private readonly detachedNodesById = new Map<number, WeakRef<VirtualNode>>();
	private readonly detachedStrongFallback = new Map<number, VirtualNode>();
	private _hasUnregisteredDetachedChildren = false;
	private readonly detachedRegistry: FinalizationRegistry<number> | null =
		typeof FinalizationRegistry === 'function'
			? new FinalizationRegistry<number>((id) => {
					const ref = this.detachedNodesById.get(id);
					if (ref && ref.deref() === undefined) {
						this.detachedNodesById.delete(id);
					}
				})
			: null;
	/** @internal */
	mutationSink: DocumentMutationSink | null = null;
	private geometryReader: GeometryReader | null = null;
	private customElementHooks: CustomElementLifecycleHooks | null = null;
	/** @internal */
	_deferredCloneElements: VirtualElement[] | null = null;
	/** @internal */
	_skipDetachedRegister = false;
	/** @internal */
	_vdomActiveElement: VirtualElement | null = null;
	_onFocusChange: ((nodeId: number, focused: boolean) => void) | null = null;
	_onValueChange: ((nodeId: number, value: string) => void) | null = null;
	_suppressHostFocusSync = false;
	_suppressHostValueSync = false;
	/** @internal */
	_pointerLockElement: VirtualElement | null = null;
	/** @internal */
	_pointerCaptureTargets = new Map<number, VirtualElement>();
	/** @internal */
	_fullscreenElement: VirtualElement | null = null;
	/** @internal */
	_onRequestPointerLock:
		((el: VirtualElement, options?: unknown) => Promise<void>) | null = null;
	/** @internal */
	_onExitPointerLock: (() => void) | null = null;
	/** @internal */
	_onSetPointerCapture:
		((el: VirtualElement, pointerId: number) => void) | null = null;
	/** @internal */
	_onReleasePointerCapture:
		((el: VirtualElement, pointerId: number) => void) | null = null;
	/** @internal */
	_onRequestFullscreen:
		((el: VirtualElement, options?: unknown) => Promise<void>) | null = null;
	/** @internal */
	_onExitFullscreen: (() => Promise<void>) | null = null;
	/** @internal */
	_onScrollTo:
		| ((
				nodeId: number,
				left: number | undefined,
				top: number | undefined,
				behavior?: string,
		  ) => void)
		| null = null;
	/** @internal */
	_onScrollIntoView: ((nodeId: number, arg?: unknown) => void) | null = null;
	/** @internal */
	_windowEventTarget: VirtualEventTarget | null = null;
	/** @internal */
	_windowObject: unknown = null;
	/** @internal */
	_exposedDocument: unknown = null;
	/** @internal */
	_activeObserverCount = 0;
	/** @internal */
	_inertParentDoc: VirtualDocument | null = null;
	/** @internal */
	_layoutMutationVersion = 0;
	/** @internal */
	_tagCacheVersion = 0;
	/** @internal */
	_classCacheVersion = 0;
	/** @internal */
	_detachedClassVersion = 0;
	/** @internal */
	_fragmentIdCacheVer = 0;
	/** @internal Bumped on detached child-list mutations so detached live collections stay fresh without clearing doc caches. */
	_detachedChildVersion = 0;
	/** @internal */
	_detachedAttrVersion = 0;
	/** @internal */
	_attrQueryVersion = 0;
	/** @internal Bounded per-root attribute selector cache for detached elements. */
	_detachedAttrCache: WeakMap<
		VirtualElement,
		{
			childVer: number;
			attrVer: number;
			entries: Map<string, VirtualElement[]>;
		}
	> | null = null;
	/** @internal Bounded per-root querySelectorAll result cache for non-pseudo combinator/compound selectors. */
	_selectorResultCache: WeakMap<
		VirtualNode,
		Map<
			string,
			{
				tagVer: number;
				classVer: number;
				idVer: number;
				attrVer: number;
				detVer: number;
				depMask: number;
				result: VirtualElement[];
			}
		>
	> | null = null;
	/** @internal Bounded per-root querySelector single-match result cache for cacheable selectors. */
	_singleSelectorResultCache: WeakMap<
		VirtualNode,
		{
			tagVer: number;
			classVer: number;
			idVer: number;
			attrVer: number;
			detVer: number;
			entries: Map<string, VirtualElement | null>;
		}
	> | null = null;
	/** @internal */
	_tagQueryCache: Map<string, VirtualElement[]> = new Map();
	/** @internal */
	_classQueryCache: Map<string, VirtualElement[]> = new Map();
	/** @internal Tag-scoped class buckets (`tag\0class`) seeded from large tag-bucket qsa scans. */
	_tagClassCache: Map<string, VirtualElement[]> = new Map();
	/** @internal */
	_attrQueryCache: Map<string, VirtualElement[]> = new Map();
	/** @internal */
	_attrQueryNames: Set<string> = new Set();
	/** @internal */
	_onElementCreated: ((el: VirtualElement) => void) | null = null;
	/** @internal Callback invoked after a top-level HTML parse completes with elements created outside inert `<template>` contents. */
	_onParsedElementsReady: ((elements: VirtualElement[]) => void) | null = null;
	/** @internal Callback invoked when an inert associated document (e.g. `<template>` contents ownerDocument) is lazily created. */
	_onInertDocumentCreated: ((subDoc: VirtualDocument) => void) | null = null;
	/** @internal Depth counter > 0 while parsing/cloning inert `<template>` contents (suppresses custom element upgrades per HTML spec). */
	_inertTemplateDepth = 0;
	/** @internal Depth counter > 0 while inside `parseHTMLInto`. */
	_inHtmlParseDepth = 0;
	/** @internal Depth counter > 0 while emitting attach mutations for a node/fragment insert batch. */
	_insertBatchDepth = 0;
	/** @internal Callback invoked once the outermost insert batch finishes emitting attach mutations. */
	_onInsertBatchDone: (() => void) | null = null;
	/** @internal Suppresses `createText` mutations (e.g. for inert `<script>` bodies). */
	_suppressTextMutations = false;
	private _templateContentsOwnerDoc: VirtualDocument | null = null;
	private _baseElement: VirtualElement | null = null;
	private _baseElementDirty = false;
	/** @internal */
	_onTitleChange: ((title: string) => void) | null = null;
	/** @internal */
	_onAdSlotCandidate: ((el: VirtualElement) => void) | null = null;
	private _lastEmittedTitle = '';
	private readonly pendingRemovedFromHost = new Set<VirtualNode>();
	private disposed = false;

	constructor(options: VirtualDocumentOptions | string | null = {}) {
		super(null, 0);
		this._connected = true;
		this.url =
			typeof options === 'string'
				? options
				: ((options ?? {}).url ?? 'about:blank');
		this.origin = parseOrigin(this.url);
		this.nodesById.set(0, this);
	}

	/** @internal */
	_setUrlAndOrigin(url: string, origin?: string): void {
		this.url = url;
		this.origin = origin ?? parseOrigin(url);
	}

	/** @internal */
	_notifyTitleMaybeChanged(): void {
		if (!this._onTitleChange || this.disposed) return;
		const next = this.title;
		if (next !== this._lastEmittedTitle) {
			this._lastEmittedTitle = next;
			this._onTitleChange(next);
		}
	}

	/** @internal */
	_markBaseElementDirty(): void {
		this._baseElementDirty = true;
	}

	private _findFirstBaseElement(): VirtualElement | null {
		const stack: VirtualNode[] = [];
		const kids = this._childNodes;
		for (let i = kids.length - 1; i >= 0; i--) {
			const c = kids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE) stack.push(c);
		}
		while (stack.length > 0) {
			const el = stack.pop() as VirtualElement;
			if (el.localName === 'base' && el.hasAttribute('href')) {
				return el;
			}
			const children = el._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE) stack.push(c);
			}
		}
		return null;
	}

	override get baseURI(): string {
		if (this._baseElementDirty) {
			this._baseElement = this._findFirstBaseElement();
			this._baseElementDirty = false;
		}
		const baseEl = this._baseElement;
		const raw = baseEl?.getAttribute('href');
		if (raw !== null && raw !== undefined) {
			const trimmed = raw.trim();
			if (trimmed) {
				try {
					return this.url && this.url !== 'about:blank'
						? new URL(trimmed, this.url).href
						: new URL(trimmed).href;
				} catch {
					// Fall back to document URL if <base href> is invalid.
				}
			}
		}
		return this.url;
	}

	/** @internal */
	_setWindowIntegration(
		events: VirtualEventTarget | null,
		win: unknown,
		exposedDoc?: unknown,
	): void {
		this._windowEventTarget = events;
		this._windowObject = win;
		if (exposedDoc !== undefined) {
			this._exposedDocument = exposedDoc;
		}
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	get timeline(): VirtualDocumentTimeline {
		if (!this._timeline) {
			this._timeline = new VirtualDocumentTimeline();
		}
		return this._timeline;
	}

	getAnimations(): VirtualAnimation[] {
		const root = this.documentElement;
		return root ? root.getAnimations({ subtree: true }) : [];
	}

	elementsFromPoint(x: number, y: number): VirtualElement[] {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
		const root = this.documentElement;
		if (!root) return [];
		return hitTestSubtreeElements(this, x, y);
	}

	elementFromPoint(x: number, y: number): VirtualElement | null {
		const hits = this.elementsFromPoint(x, y);
		return hits.length > 0 ? hits[0] : null;
	}

	/** @internal Updates activeElement and invalidates :focus / :focus-within style caches. */
	_setActiveElement(next: VirtualElement | null): void {
		const prev = this._vdomActiveElement;
		if (prev === next) return;
		this._vdomActiveElement = next;
		const invalidateFocusChain = (el: VirtualElement | null): void => {
			let cur: VirtualNode | null = el;
			while (cur) {
				if (cur instanceof VirtualElement) {
					cur._invalidateStyleState();
				}
				cur = cur._parentNode;
			}
		};
		invalidateFocusChain(prev);
		invalidateFocusChain(next);
	}

	get activeElement(): VirtualElement | null {
		let active = this._vdomActiveElement;
		if (!active) return this.body ?? this.documentElement ?? null;
		// Retarget through nested shadow roots to the outermost light-DOM host.
		while (true) {
			const sr = getContainingShadowRoot(active);
			if (!sr) break;
			active = sr.host;
		}
		return active;
	}

	get pointerLockElement(): VirtualElement | null {
		return this._pointerLockElement;
	}

	get fullscreenElement(): VirtualElement | null {
		return this._fullscreenElement;
	}

	get fullscreenEnabled(): boolean {
		return true;
	}

	exitPointerLock(): void {
		if (this._onExitPointerLock) {
			this._onExitPointerLock();
			return;
		}
		if (this._pointerLockElement !== null) {
			this._pointerLockElement = null;
			this.dispatchEvent(
				new VirtualEvent('pointerlockchange', {
					bubbles: false,
					cancelable: false,
				}),
			);
		}
	}

	exitFullscreen(): Promise<void> {
		if (this._onExitFullscreen) {
			return this._onExitFullscreen();
		}
		const prev = this._fullscreenElement;
		if (prev !== null) {
			this._fullscreenElement = null;
			prev.dispatchEvent(
				new VirtualEvent('fullscreenchange', {
					bubbles: true,
					cancelable: false,
					composed: true,
				}),
			);
		}
		return Promise.resolve();
	}

	private allocateId(): number {
		return this.nextNodeId++;
	}

	/** @internal */
	_allocateNodeId(): number {
		return this.allocateId();
	}

	private static readonly DETACHED_STRONG_CACHE_LIMIT = 512;

	/** @internal */
	registerDetachedNode(node: VirtualNode): void {
		if (this._skipDetachedRegister) {
			this._hasUnregisteredDetachedChildren = true;
			return;
		}
		// Buffer transient detached nodes in detachedStrongFallback to avoid
		// WeakRef + FinalizationRegistry register/unregister churn on
		// create/append/remove cycles. Batch-flush once bounded to avoid
		// per-node iterator/tuple allocations from Map.entries().next().
		node._detachedTracked = true;
		this.detachedStrongFallback.set(node.nodeId, node);
		if (
			USE_NATIVE_WEAK_REF &&
			this._inHtmlParseDepth === 0 &&
			this.detachedStrongFallback.size >
				VirtualDocument.DETACHED_STRONG_CACHE_LIMIT
		) {
			this._flushPendingDetachedNodes();
		}
	}

	private promoteNodeToConnected(node: VirtualNode): void {
		node._connected = true;
		const id = node.nodeId;
		if (!node._detachedTracked) {
			this.nodesById.set(id, node);
			return;
		}
		node._detachedTracked = false;
		if (
			this.detachedStrongFallback.size > 0 &&
			this.detachedStrongFallback.delete(id)
		) {
			this.nodesById.set(id, node);
			return;
		}
		if (USE_NATIVE_WEAK_REF && this.detachedNodesById.delete(id)) {
			// Pruned lazily in _flushPendingDetachedNodes; no FinalizationRegistry unregister.
		}
		this.nodesById.set(id, node);
	}

	/** @internal */
	_flushPendingDetachedNodesIfFull(): void {
		if (
			this.detachedStrongFallback.size >
			VirtualDocument.DETACHED_STRONG_CACHE_LIMIT
		) {
			this._flushPendingDetachedNodes();
		}
	}

	/** @internal */
	_flushPendingDetachedNodes(): void {
		if (!USE_NATIVE_WEAK_REF || this.detachedStrongFallback.size === 0) return;
		const registry = this.detachedRegistry;
		for (const node of this.detachedStrongFallback.values()) {
			// Register only detached subtree roots in WeakRef so deep
			// cloneNode/importNode avoids thousands of per-child allocations.
			if (node._parentNode !== null) {
				this._hasUnregisteredDetachedChildren = true;
				continue;
			}
			const id = node.nodeId;
			this.detachedNodesById.set(id, new WeakRef(node));
			// No unregister token: the callback checks ref.deref() === undefined
			// before deleting, avoiding FinalizationRegistry unregister churn on
			// create/append/remove cycles and eliminating same-turn O(N) scans
			// (ECMAScript keeps WeakRef targets alive until end of turn).
			registry?.register(node, id);
		}
		this.detachedStrongFallback.clear();
	}

	/** @internal */
	_untrackDetachedChild(node: VirtualNode): void {
		if (!node._detachedTracked) return;
		if (
			this.detachedStrongFallback.size > 0 &&
			this.detachedStrongFallback.delete(node.nodeId)
		) {
			node._detachedTracked = false;
			this._hasUnregisteredDetachedChildren = true;
		}
	}

	private demoteNodeToDetached(node: VirtualNode): void {
		if (node.nodeId === 0) return;
		node._connected = false;
		this.nodesById.delete(node.nodeId);
		if (node._parentNode !== null) {
			this._hasUnregisteredDetachedChildren = true;
			return;
		}
		this.registerDetachedNode(node);
	}

	/** @internal */
	/** @internal */
	_shadowRoots = new Set<VirtualShadowRoot>();
	/** @internal */
	private _onShadowAdoptedStyleSheetsChange:
		((sr: VirtualShadowRoot) => void) | null = null;

	setShadowAdoptedStyleSheetsHook(
		cb: ((sr: VirtualShadowRoot) => void) | null,
	): void {
		this._onShadowAdoptedStyleSheetsChange = cb;
	}

	/** @internal */
	_notifyShadowAdoptedStyleSheetsChange(sr: VirtualShadowRoot): void {
		this._onShadowAdoptedStyleSheetsChange?.(sr);
	}

	_createShadowRoot(
		host: VirtualElement,
		init: VirtualShadowRootInit,
	): VirtualShadowRoot {
		const id = this.allocateId();
		const sr = new VirtualShadowRoot(this, id, host, init);
		if (host._connected) {
			sr._connected = true;
			this._shadowRoots.add(sr);
			this.nodesById.set(id, sr);
		} else {
			this.registerDetachedNode(sr);
		}
		return sr;
	}

	setMutationSink(sink: DocumentMutationSink | null): void {
		this.mutationSink = sink;
	}

	setGeometryReader(reader: GeometryReader | null): void {
		this.geometryReader = reader;
	}

	setCustomElementHooks(hooks: CustomElementLifecycleHooks | null): void {
		this.customElementHooks = hooks;
	}

	/** @internal */
	_onAttributeChanged(
		el: VirtualElement,
		name: string,
		oldValue: string | null,
		newValue: string | null,
	): void {
		if (!this.disposed) {
			this.customElementHooks?.onAttributeChanged?.(
				el,
				name,
				oldValue,
				newValue,
			);
		}
	}

	/** @internal */
	_notifyCustomElementDefined(el: VirtualElement): void {
		if (el._isCustomElementDefined) return;
		el._isCustomElementDefined = true;
		if (el.nodeId > 0) {
			// Direct custom-element construction (`new MyEl()` via `BridgeHTMLElement`)
			// allocates a nodeId without going through `createElement`, so register it
			// and emit `createElement` before `customElementDefined` / `attachShadow` /
			// `appendChild` mutations reference this nodeId on the host.
			if (!this.getNodeById(el.nodeId)) {
				this.registerDetachedNode(el);
				this._emitMutation({
					kind: 'createElement',
					nodeId: el.nodeId,
					tagName: el.localName,
				});
			}
			this._emitMutation({
				kind: 'customElementDefined',
				nodeId: el.nodeId,
			});
		}
	}

	/** @internal */
	_bumpClassCache(prev?: string | null, next?: string | null): void {
		const cache = this._classQueryCache;
		if (prev === undefined && next === undefined) {
			this._classCacheVersion++;
			if (cache.size > 0) cache.clear();
			if (this._tagClassCache.size > 0) this._tagClassCache.clear();
			return;
		}
		const p = prev ?? null;
		const n = next ?? null;
		if (p === n) return;
		this._classCacheVersion++;
		if (this._tagClassCache.size > 0) this._tagClassCache.clear();
		if (cache.size === 0) return;
		if (cache.size <= 4) {
			for (const key of cache.keys()) {
				let sp = key.indexOf(' ');
				if (sp !== -1) {
					let start = 0;
					let hit = false;
					while (true) {
						const token = sp === -1 ? key.slice(start) : key.slice(start, sp);
						if (
							hasClassTokenInString(p, token) !==
							hasClassTokenInString(n, token)
						) {
							hit = true;
							break;
						}
						if (sp === -1) break;
						start = sp + 1;
						sp = key.indexOf(' ', start);
					}
					if (hit) cache.delete(key);
				} else if (
					hasClassTokenInString(p, key) !== hasClassTokenInString(n, key)
				) {
					cache.delete(key);
				}
			}
			return;
		}
		if (p !== n && p !== null && n !== null) {
			const shorter = p.length <= n.length ? p : n;
			const longer = p.length <= n.length ? n : p;
			if (
				longer.length > shorter.length + 1 &&
				longer.charCodeAt(shorter.length) === 32 &&
				longer.startsWith(shorter)
			) {
				const tail = longer.slice(shorter.length + 1);
				if (tail.length > 0 && !hasClassWhitespace(tail)) {
					cache.delete(tail);
					const tLen = tail.length;
					for (const key of cache.keys()) {
						if (!key.includes(' ')) continue;
						let idx = key.indexOf(tail);
						while (idx !== -1) {
							const beforeOk = idx === 0 || key.charCodeAt(idx - 1) === 32;
							const end = idx + tLen;
							const afterOk = end === key.length || key.charCodeAt(end) === 32;
							if (beforeOk && afterOk) {
								cache.delete(key);
								break;
							}
							idx = key.indexOf(tail, idx + 1);
						}
					}
					return;
				}
			}
		}
		CLASS_CACHE_PREV_SET.clear();
		CLASS_CACHE_NEXT_SET.clear();
		CLASS_CACHE_CHANGED_SET.clear();
		addClassTokensToSet(p, CLASS_CACHE_PREV_SET);
		addClassTokensToSet(n, CLASS_CACHE_NEXT_SET);
		for (const t of CLASS_CACHE_PREV_SET) {
			if (!CLASS_CACHE_NEXT_SET.has(t)) CLASS_CACHE_CHANGED_SET.add(t);
		}
		for (const t of CLASS_CACHE_NEXT_SET) {
			if (!CLASS_CACHE_PREV_SET.has(t)) CLASS_CACHE_CHANGED_SET.add(t);
		}
		if (CLASS_CACHE_CHANGED_SET.size > 0) {
			for (const key of cache.keys()) {
				if (CLASS_CACHE_CHANGED_SET.has(key)) {
					cache.delete(key);
					continue;
				}
				let sp = key.indexOf(' ');
				if (sp !== -1) {
					let start = 0;
					while (true) {
						const token = sp === -1 ? key.slice(start) : key.slice(start, sp);
						if (CLASS_CACHE_CHANGED_SET.has(token)) {
							cache.delete(key);
							break;
						}
						if (sp === -1) break;
						start = sp + 1;
						sp = key.indexOf(' ', start);
					}
				}
			}
		}
		CLASS_CACHE_PREV_SET.clear();
		CLASS_CACHE_NEXT_SET.clear();
		CLASS_CACHE_CHANGED_SET.clear();
	}

	/** @internal */
	_bumpTagCache(): void {
		this._tagCacheVersion++;
		if (this._tagQueryCache.size > 0) this._tagQueryCache.clear();
		if (this._tagClassCache.size > 0) this._tagClassCache.clear();
	}

	/** @internal */
	_bumpSelectorCache(): void {
		this._fragmentIdCacheVer++;
		this._bumpTagCache();
		this._bumpClassCache();
		if (this._attrQueryCache.size > 0) {
			this._attrQueryCache.clear();
			this._attrQueryNames.clear();
		}
	}

	/** @internal */
	_bumpAttrCache(name: string): void {
		const names = this._attrQueryNames;
		if (names.size === 0 || !names.has(name)) return;
		const cache = this._attrQueryCache;
		if (cache.size > 0) {
			const prefix = name + '\0';
			for (const key of cache.keys()) {
				if (key === name || key.startsWith(prefix)) {
					cache.delete(key);
				}
			}
		}
		if (this._detachedAttrCache !== null) {
			this._detachedAttrVersion++;
		}
		this._attrQueryVersion++;
		names.delete(name);
	}

	/** @internal */
	_emitMutation(event: DocumentMutationEvent): void {
		this._layoutMutationVersion++;
		if (!this.disposed && this.mutationSink) {
			this.mutationSink(event);
		}
	}

	/** @internal Returns the spec-mandated inert associated document for `<template>.content`. */
	_getTemplateContentsOwnerDocument(): VirtualDocument {
		if (this._inertParentDoc) return this;
		if (!this._templateContentsOwnerDoc) {
			const inertDoc = new VirtualDocument({ url: this.url });
			inertDoc._inertParentDoc = this;
			this._templateContentsOwnerDoc = inertDoc;
			this._onInertDocumentCreated?.(inertDoc);
		}
		return this._templateContentsOwnerDoc;
	}

	/** @internal */
	_onHostLayoutSync(nodeId: number, changed = true): void {
		// Bump only when the host's geometry really changed: a sync read runs
		// inside the ResizeObserver/IntersectionObserver poll, so an unconditional
		// bump re-arms the poll every 120ms and drops the geometry cache it just
		// filled (layout thrash, visible as flicker on Google sign-in).
		if (changed) this._layoutMutationVersion++;
		const node = this.getNodeById(nodeId);
		if (node instanceof VirtualElement) {
			node._clearPendingSameTickGeometry();
		}
	}

	/** @internal */
	get _hasGeometryReader(): boolean {
		return this.geometryReader !== null;
	}

	/** @internal Direct host-measured geometry read without `_applySameTickGeometry` recursion. */
	_readMeasuredGeometry(nodeId: number): VirtualGeometryMetrics | null {
		return this.geometryReader ? this.geometryReader(nodeId) : null;
	}

	/** @internal */
	_readGeometry(nodeId: number): VirtualGeometryMetrics | null {
		const base = this.geometryReader ? this.geometryReader(nodeId) : null;
		const node = this.getNodeById(nodeId);
		if (node instanceof VirtualElement) {
			if (
				base === null &&
				node._inlineGeom === null &&
				node._zeroGeomVer === this._layoutMutationVersion
			) {
				return null;
			}
			return node._applySameTickGeometry(base);
		}
		return base;
	}

	getNodeById(nodeId: number): VirtualNode | null {
		const connected = this.nodesById.get(nodeId);
		if (connected) return connected;
		const ref = this.detachedNodesById.get(nodeId);
		if (ref) {
			const derefed = ref.deref();
			if (derefed) return derefed;
			this.detachedNodesById.delete(nodeId);
		}
		const fallback = this.detachedStrongFallback.get(nodeId);
		if (fallback) return fallback;
		if (this._hasUnregisteredDetachedChildren) {
			for (const root of this.detachedStrongFallback.values()) {
				const kids0 = root._childNodes;
				if (kids0.length === 0) continue;
				const stack = kids0.slice();
				while (stack.length > 0) {
					const cur = stack.pop()!;
					if (cur.nodeId === nodeId) {
						return cur;
					}
					const kids = cur._childNodes;
					for (let i = kids.length - 1; i >= 0; i--) {
						stack.push(kids[i]);
					}
				}
			}
			for (const [id, rootRef] of this.detachedNodesById) {
				const root = rootRef.deref();
				if (!root) {
					this.detachedNodesById.delete(id);
					continue;
				}
				const stack = root._childNodes.slice();
				while (stack.length > 0) {
					const cur = stack.pop()!;
					if (cur.nodeId === nodeId) {
						return cur;
					}
					const kids = cur._childNodes;
					for (let i = kids.length - 1; i >= 0; i--) {
						stack.push(kids[i]);
					}
				}
			}
		}
		return null;
	}

	get documentElement(): VirtualElement | null {
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	private _childrenCache: VirtualElement[] | null = null;
	private _childrenCacheVer = -1;

	private _getChildrenCached(): VirtualElement[] {
		if (
			this._childrenCache !== null &&
			this._childrenCacheVer === this._childListVer
		) {
			return this._childrenCache;
		}
		const kids = this._childNodes;
		const out: VirtualElement[] = [];
		for (let i = 0; i < kids.length; i++) {
			const child = kids[i];
			if (child.nodeType === NODE_TYPE.ELEMENT_NODE) {
				out.push(child as VirtualElement);
			}
		}
		this._childrenCache = out;
		this._childrenCacheVer = this._childListVer;
		return out;
	}

	get children(): VirtualElement[] {
		return this._getChildrenCached();
	}

	get childElementCount(): number {
		return this._getChildrenCached().length;
	}

	get firstElementChild(): VirtualElement | null {
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get lastElementChild(): VirtualElement | null {
		for (let i = this.childNodes.length - 1; i >= 0; i--) {
			const child = this.childNodes[i];
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get scrollingElement(): VirtualElement | null {
		return this.compatMode === 'BackCompat' ? this.body : this.documentElement;
	}

	get head(): VirtualElement | null {
		const root = this.documentElement;
		if (!root) return null;
		for (const child of root.childNodes) {
			if (child instanceof VirtualElement && child.localName === 'head') {
				return child;
			}
		}
		return null;
	}

	get body(): VirtualElement | null {
		const root = this.documentElement;
		if (!root) return null;
		for (const child of root.childNodes) {
			if (
				child instanceof VirtualElement &&
				(child.localName === 'body' || child.localName === 'frameset')
			) {
				return child;
			}
		}
		return null;
	}

	set body(value: VirtualElement | null) {
		if (
			!(value instanceof VirtualElement) ||
			(value.localName !== 'body' && value.localName !== 'frameset') ||
			(value.namespaceURI !== null &&
				value.namespaceURI !== 'http://www.w3.org/1999/xhtml')
		) {
			throw createDOMException(
				"Failed to set the 'body' property on 'Document': The new body element must be either a 'BODY' or 'FRAMESET' element.",
				'HierarchyRequestError',
			);
		}
		const current = this.body;
		if (current === value) return;
		if (current !== null) {
			current.parentNode?.replaceChild(value, current);
			return;
		}
		const root = this.documentElement;
		if (!root) {
			throw createDOMException(
				"Failed to set the 'body' property on 'Document': No document element exists.",
				'HierarchyRequestError',
			);
		}
		root.appendChild(value);
	}

	get title(): string {
		const titleEl = this.querySelector('title');
		if (!titleEl) return '';
		// WHATWG HTML 3.1.2: strip leading/trailing ASCII whitespace and collapse runs to a single space.
		const raw = titleEl.textContent;
		if (!raw) return '';
		let lo = 0;
		let hi = raw.length;
		while (lo < hi && isAsciiWs(raw.charCodeAt(lo))) lo++;
		while (hi > lo && isAsciiWs(raw.charCodeAt(hi - 1))) hi--;
		if (lo === hi) return '';
		let dirty = false;
		let prevSpace = false;
		for (let i = lo; i < hi; i++) {
			const c = raw.charCodeAt(i);
			if (c === 32) {
				if (prevSpace) {
					dirty = true;
					break;
				}
				prevSpace = true;
			} else if (c === 9 || c === 10 || c === 12 || c === 13) {
				dirty = true;
				break;
			} else {
				prevSpace = false;
			}
		}
		if (!dirty) return lo === 0 && hi === raw.length ? raw : raw.slice(lo, hi);
		let out = '';
		let start = lo;
		let i = lo;
		while (i < hi) {
			const c = raw.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
				out += raw.slice(start, i) + ' ';
				i++;
				while (i < hi) {
					const c2 = raw.charCodeAt(i);
					if (c2 === 32 || c2 === 9 || c2 === 10 || c2 === 12 || c2 === 13) i++;
					else break;
				}
				start = i;
			} else {
				i++;
			}
		}
		return start < hi ? out + raw.slice(start, hi) : out;
	}

	set title(value: string) {
		let titleEl = this.querySelector('title');
		if (!titleEl) {
			const head = this.head;
			if (!head) return;
			titleEl = this.createElement('title');
			head.appendChild(titleEl);
		}
		titleEl.textContent = value;
		this._notifyTitleMaybeChanged();
	}

	getHTML(options?: VirtualGetHTMLOptions): string {
		return serializeGetHTMLChildren(this, options);
	}

	/** @internal */
	override _getTextContent(): null {
		return null;
	}

	/** @internal */
	override _setTextContent(_value: string): void {
		// Setting document.textContent is a no-op per the DOM specification.
	}

	createElement(tagName: string): VirtualElement {
		const rawName = typeof tagName === 'string' ? tagName : String(tagName);
		const normalized = this._isXML ? rawName : asciiLower(rawName);
		if (isSimpleHtmlTagName(rawName)) {
			return this._createElementTrusted(normalized, HTML_NS);
		}
		if (!rawName || !XML_NAME_RE.test(rawName)) {
			throw createDOMException(
				`Failed to execute 'createElement' on 'Document': The tag name provided ('${rawName}') is not a valid name.`,
				'InvalidCharacterError',
			);
		}
		return this.createElementNS(HTML_NS, normalized);
	}

	createElementNS(
		namespaceURI: string | null,
		qualifiedName: string,
	): VirtualElement {
		const { ns, qname } = validateAndExtractQName(
			'createElementNS',
			namespaceURI,
			qualifiedName,
		);
		return this._createElementTrusted(qname, ns);
	}

	/**
	 * Creates an element without re-running the XML name validation regex.
	 * Callers must pass an already-validated tag name.
	 * @internal
	 */
	_createElementTrusted(
		localTagLower: string,
		namespaceURI: string | null,
	): VirtualElement {
		const id = this.allocateId();
		const ns =
			namespaceURI === null || namespaceURI === undefined || namespaceURI === ''
				? null
				: namespaceURI;
		const el = new VirtualElement(this, id, localTagLower, ns);
		this.registerDetachedNode(el);
		if (this._hasLiveMutationSink()) {
			this._emitMutation({
				kind: 'createElement',
				nodeId: id,
				tagName: el.localName,
			});
		} else {
			this._layoutMutationVersion++;
		}
		if (this._deferredCloneElements && this._inertTemplateDepth === 0) {
			this._deferredCloneElements.push(el);
		}
		this._onElementCreated?.(el);
		return el;
	}

	/** @internal Register a directly constructed custom element (e.g. `new MyEl()`) for host sync. */
	_registerConstructedElement(el: VirtualElement): void {
		this.registerDetachedNode(el);
		this._emitMutation({
			kind: 'createElement',
			nodeId: el.nodeId,
			tagName: el.localName,
		});
	}

	/** @internal Defer custom element upgrades across recursive cloneNode/importNode until attributes & shadow roots are copied. */
	_withDeferredUpgrades<T>(fn: () => T): T {
		const isOutermost =
			this._inHtmlParseDepth === 0 && this._deferredCloneElements === null;
		const batch = isOutermost ? [] : null;
		if (batch) {
			this._deferredCloneElements = batch;
		}
		this._inHtmlParseDepth++;
		try {
			return fn();
		} finally {
			this._inHtmlParseDepth--;
			if (this._inHtmlParseDepth === 0) {
				this._flushPendingDetachedNodes();
			}
			if (batch) {
				this._deferredCloneElements = null;
				if (batch.length > 0 && this._onParsedElementsReady) {
					this._onParsedElementsReady(batch);
				}
			}
		}
	}

	importNode<T extends VirtualNode>(node: T, deep = false): T {
		if (!node || typeof node !== 'object') {
			throw createDOMException(
				"Failed to execute 'importNode': parameter 1 is not of type 'Node'.",
				'TypeError',
			);
		}
		if (
			node.nodeType === NODE_TYPE.DOCUMENT_NODE ||
			node instanceof VirtualShadowRoot
		) {
			throw createDOMException(
				"Failed to execute 'importNode': The node provided cannot be imported.",
				'NotSupportedError',
			);
		}
		return this._withDeferredUpgrades(() =>
			this._importNodeInternal(node, deep),
		);
	}

	/** @internal */
	_importNodeInternal<T extends VirtualNode>(node: T, deep = false): T {
		if (
			node.nodeType !== NODE_TYPE.ELEMENT_NODE &&
			isVirtualDocumentFragmentLike(node)
		) {
			const frag = this.createDocumentFragment();
			if (deep && Array.isArray(node._childNodes)) {
				const kids = node._childNodes;
				for (let i = 0; i < kids.length; i++) {
					frag._insertBeforeInternal(
						this._importNodeInternal(kids[i], true),
						null,
					);
				}
			}
			return frag as unknown as T;
		}
		if (node instanceof VirtualElement) {
			const ns = node._namespaceURI;
			const clone =
				ns && ns !== 'http://www.w3.org/1999/xhtml'
					? this.createElementNS(ns, node.localName)
					: this.createElement(node.localName);
			for (const [k, v] of node._attrMap) {
				clone._setAttributeInternal(k, v);
			}
			if (node._attrNamespaces && node._attrNamespaces.size > 0) {
				clone._attrNamespaces = new Map(node._attrNamespaces);
			}
			if (deep) {
				if (node._vdomShadowRoot?.clonable) {
					const clonedSr = clone.attachShadow({
						mode: node._vdomShadowRoot.mode,
						delegatesFocus: node._vdomShadowRoot.delegatesFocus,
						slotAssignment: node._vdomShadowRoot.slotAssignment,
						clonable: true,
						serializable: node._vdomShadowRoot.serializable,
						_declarative: node._vdomShadowRoot._declarative,
					});
					const srKids = node._vdomShadowRoot._childNodes;
					for (let i = 0; i < srKids.length; i++) {
						clonedSr._insertBeforeInternal(
							this._importNodeInternal(srKids[i], true),
							null,
						);
					}
				}
				if (node.localName === 'template' && node.content && clone.content) {
					const tplDoc = clone.content._ownerDocument ?? this;
					const tplKids = node.content._childNodes;
					for (let i = 0; i < tplKids.length; i++) {
						clone.content._insertBeforeInternal(
							tplDoc._importNodeInternal(tplKids[i], true),
							null,
						);
					}
				} else {
					const kids = node._childNodes;
					for (let i = 0; i < kids.length; i++) {
						clone._insertBeforeInternal(
							this._importNodeInternal(kids[i], true),
							null,
						);
					}
				}
			}
			return clone as unknown as T;
		}
		if (node.nodeType === NODE_TYPE.TEXT_NODE || node.nodeType === 4) {
			const data =
				(node as unknown as { data?: string }).data ?? node.textContent ?? '';
			return this.createTextNode(data) as unknown as T;
		}
		if (node.nodeType === NODE_TYPE.COMMENT_NODE) {
			const data =
				(node as unknown as { data?: string }).data ?? node.textContent ?? '';
			return this.createComment(data) as unknown as T;
		}
		return this.createDocumentFragment() as unknown as T;
	}

	adoptNode<T extends VirtualNode>(node: T): T {
		if (!node || typeof node !== 'object') {
			throw createDOMException(
				"Failed to execute 'adoptNode': parameter 1 is not of type 'Node'.",
				'TypeError',
			);
		}
		if (
			node.nodeType === NODE_TYPE.DOCUMENT_NODE ||
			node instanceof VirtualShadowRoot
		) {
			throw createDOMException(
				"Failed to execute 'adoptNode': The node provided cannot be adopted.",
				'NotSupportedError',
			);
		}
		if (node._parentNode) {
			node._parentNode.removeChild(node);
		}
		const prevDoc = node._ownerDocument;
		if (prevDoc === this) {
			return node;
		}
		const adoptSubtree = (n: VirtualNode): void => {
			if (prevDoc) {
				prevDoc.nodesById.delete(n.nodeId);
				prevDoc.detachedNodesById.delete(n.nodeId);
				prevDoc.detachedStrongFallback.delete(n.nodeId);
				prevDoc.detachedRegistry?.unregister(n);
				if (n instanceof VirtualElement && n.id) {
					prevDoc._updateIdIndex(n, n.id, null);
				}
			}
			n._ownerDocument = this;
			const newId = this.allocateId();
			(n as { nodeId: number }).nodeId = newId;
			this.registerDetachedNode(n);
			if (n instanceof VirtualShadowRoot) {
				prevDoc?._shadowRoots.delete(n);
				n._needsHostRecreate = true;
				if (n.host.isConnected) {
					this._shadowRoots.add(n);
				}
			}
			if (n instanceof VirtualElement) {
				this._emitMutation({
					kind: 'createElement',
					nodeId: newId,
					tagName: n.localName,
				});
				for (const [attrName, attrVal] of n._attrMap) {
					this._emitMutation({
						kind: 'setAttribute',
						nodeId: newId,
						name: attrName,
						value: attrVal,
					});
				}
				if (n._isCustomElementDefined) {
					this._emitMutation({
						kind: 'customElementDefined',
						nodeId: newId,
					});
				}
			} else if (n instanceof VirtualText) {
				this._emitMutation({
					kind: 'createText',
					nodeId: newId,
					data: n.data,
				});
			}
			for (const child of n._childNodes) {
				adoptSubtree(child);
				if (
					n instanceof VirtualElement &&
					(child instanceof VirtualElement || child instanceof VirtualText)
				) {
					this._emitMutation({
						kind: 'append',
						parentId: newId,
						childId: child.nodeId,
					});
					child._hostChildSynced = true;
				}
			}
			if (n instanceof VirtualElement) {
				if (n.localName === 'template' && n.content) {
					// Keep nested <template> contents inside the inert template owner
					// document so live-document mutations are never emitted for them.
					const tplOwner = this._getTemplateContentsOwnerDocument();
					if (n.content._ownerDocument !== tplOwner) {
						const adoptInert = (inertNode: VirtualNode): void => {
							const oldDoc = inertNode._ownerDocument;
							if (oldDoc) {
								oldDoc.nodesById.delete(inertNode.nodeId);
								oldDoc.detachedNodesById.delete(inertNode.nodeId);
								oldDoc.detachedStrongFallback.delete(inertNode.nodeId);
								oldDoc.detachedRegistry?.unregister(inertNode);
								if (inertNode instanceof VirtualElement && inertNode.id) {
									oldDoc._updateIdIndex(inertNode, inertNode.id, null);
								}
							}
							inertNode._ownerDocument = tplOwner;
							(inertNode as { nodeId: number }).nodeId =
								tplOwner._allocateNodeId();
							tplOwner.registerDetachedNode(inertNode);
							for (const ch of inertNode._childNodes) {
								adoptInert(ch);
							}
							if (
								inertNode instanceof VirtualElement &&
								inertNode.localName === 'template' &&
								inertNode.content
							) {
								adoptInert(inertNode.content);
							}
							if (
								inertNode instanceof VirtualElement &&
								inertNode._vdomShadowRoot
							) {
								adoptInert(inertNode._vdomShadowRoot);
							}
						};
						adoptInert(n.content);
					}
				}
				if (n._vdomShadowRoot) {
					adoptSubtree(n._vdomShadowRoot);
				}
			}
		};
		adoptSubtree(node);
		return node;
	}

	createTextNode(data: string): VirtualText {
		const id = this.allocateId();
		const text = new VirtualText(
			this,
			id,
			typeof data === 'string' ? data : String(data),
		);
		this.registerDetachedNode(text);
		if (!this._suppressTextMutations) {
			if (this._hasLiveMutationSink()) {
				this._emitMutation({
					kind: 'createText',
					nodeId: id,
					data: text.data,
				});
			} else {
				this._layoutMutationVersion++;
			}
		}
		return text;
	}

	createComment(data: string): VirtualComment {
		const id = this.allocateId();
		const comment = new VirtualComment(
			this,
			id,
			typeof data === 'string' ? data : String(data),
		);
		this.registerDetachedNode(comment);
		return comment;
	}

	createDocumentFragment(): VirtualDocumentFragment {
		const id = this.allocateId();
		const frag = new VirtualDocumentFragment(this, id);
		this.registerDetachedNode(frag);
		return frag;
	}

	createAttribute(localName: string): {
		nodeType: 2;
		name: string;
		localName: string;
		nodeName: string;
		namespaceURI: null;
		prefix: null;
		value: string;
		nodeValue: string;
		textContent: string;
		specified: true;
		ownerElement: null;
		ownerDocument: VirtualDocument;
	} {
		const rawName = String(localName);
		if (!rawName || !XML_NAME_RE.test(rawName)) {
			throw createDOMException(
				`Failed to execute 'createAttribute' on 'Document': The local name provided ('${rawName}') is not a valid name.`,
				'InvalidCharacterError',
			);
		}
		const lower = this._isXML ? rawName : asciiLower(rawName);
		const attr = {
			nodeType: 2 as const,
			name: lower,
			localName: lower,
			nodeName: lower,
			namespaceURI: null,
			prefix: null,
			value: '',
			get nodeValue(): string {
				return this.value;
			},
			set nodeValue(v: string) {
				this.value = String(v ?? '');
			},
			get textContent(): string {
				return this.value;
			},
			set textContent(v: string) {
				this.value = String(v ?? '');
			},
			specified: true as const,
			ownerElement: null,
			ownerDocument: this,
		};
		return attr;
	}

	createAttributeNS(
		namespace: string | null,
		qualifiedName: string,
	): {
		nodeType: 2;
		name: string;
		localName: string;
		nodeName: string;
		namespaceURI: string | null;
		prefix: string | null;
		value: string;
		nodeValue: string;
		textContent: string;
		specified: true;
		ownerElement: null;
		ownerDocument: VirtualDocument;
	} {
		const { ns, prefix, localName, qname } = validateAndExtractQName(
			'createAttributeNS',
			namespace,
			qualifiedName,
		);
		return {
			nodeType: 2 as const,
			name: qname,
			localName,
			nodeName: qname,
			namespaceURI: ns,
			prefix,
			value: '',
			get nodeValue(): string {
				return this.value;
			},
			set nodeValue(v: string) {
				this.value = String(v ?? '');
			},
			get textContent(): string {
				return this.value;
			},
			set textContent(v: string) {
				this.value = String(v ?? '');
			},
			specified: true as const,
			ownerElement: null,
			ownerDocument: this,
		};
	}

	createProcessingInstruction(
		target: string,
		data: string,
	): VirtualProcessingInstruction {
		const t = String(target);
		const d = String(data);
		if (!t || !XML_NAME_RE.test(t)) {
			throw createDOMException(
				`Failed to execute 'createProcessingInstruction' on 'Document': The target provided ('${t}') is not a valid name.`,
				'InvalidCharacterError',
			);
		}
		if (d.includes('?>')) {
			throw createDOMException(
				`Failed to execute 'createProcessingInstruction' on 'Document': The data provided ('${d}') contains '?>'.`,
				'InvalidCharacterError',
			);
		}
		const id = this.nextNodeId++;
		return new VirtualProcessingInstruction(this, id, t, d);
	}

	createNSResolver(nodeResolver: VirtualNode | null): VirtualNode | null {
		return nodeResolver ?? null;
	}

	createCDATASection(data: string): VirtualCDATASection {
		if (!this._isXML) {
			throw createDOMException(
				"Failed to execute 'createCDATASection' on 'Document': This operation is not supported for HTML documents.",
				'NotSupportedError',
			);
		}
		const d = String(data);
		if (d.includes(']]>')) {
			throw createDOMException(
				"Failed to execute 'createCDATASection' on 'Document': String contains the ']]>' sequence.",
				'InvalidCharacterError',
			);
		}
		const id = this.nextNodeId++;
		return new VirtualCDATASection(this, id, d);
	}

	createMutationObserver(
		callback: VirtualMutationCallback,
	): VirtualMutationObserver {
		return new VirtualMutationObserver(callback);
	}

	/** @internal */
	_getIdMatches(id: string): readonly VirtualElement[] | undefined {
		return this.idIndex.get(id);
	}

	getElementById(id: string): VirtualElement | null {
		const key = String(id);
		if (!key) return null;
		const list = this.idIndex.get(key);
		return list && list.length > 0 ? list[0] : null;
	}

	getElementsByClassName(classNames: string): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByClassNameIn(this, classNames),
			(d) => d._classCacheVersion + d._detachedClassVersion,
		);
	}

	getElementsByTagName(tagName: string): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByTagNameIn(this, tagName),
			(d) => d._tagCacheVersion,
		);
	}

	getElementsByTagNameNS(
		namespaceURI: string | null,
		localName: string,
	): VirtualElement[] {
		return createLiveElementsCollection(
			this,
			() => getElementsByTagNameNSIn(this, namespaceURI, localName),
			(d) => d._tagCacheVersion,
		);
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	parseHTML(html: string): this {
		this._removeAllChildren();
		parseHTMLDocumentInto(html, this);
		return this;
	}

	serialize(): string {
		return serializeChildren(this);
	}

	cloneNode(deep = false): VirtualDocument {
		const clone = new VirtualDocument({ url: this.url });
		if (deep) {
			clone.parseHTML(this.serialize());
		}
		return clone;
	}

	/** @internal */
	_updateIdIndex(
		el: VirtualElement,
		oldId: string | null,
		newId: string | null,
	): void {
		if (oldId) {
			const list = this.idIndex.get(oldId);
			if (list) {
				const idx = list.indexOf(el);
				if (idx >= 0) list.splice(idx, 1);
				if (list.length === 0) this.idIndex.delete(oldId);
			}
		}
		if (newId) {
			let list = this.idIndex.get(newId);
			if (!list) {
				list = [el];
				this.idIndex.set(newId, list);
			} else if (!list.includes(el)) {
				let insertAt = list.length;
				for (let i = 0; i < list.length; i++) {
					if (precedesInTreeOrder(el, list[i])) {
						insertAt = i;
						break;
					}
				}
				list.splice(insertAt, 0, el);
			}
		}
	}

	/** @internal Check whether a detached node is still alive on the host awaiting flush. */
	_isPendingRemovedFromHost(node: VirtualNode): boolean {
		return this.pendingRemovedFromHost.has(node);
	}

	/** @internal Mark detached nodes as destroyed on the host after a mutation flush. */
	_markPendingRemovedDestroyedOnHost(): void {
		if (this.pendingRemovedFromHost.size === 0) return;
		for (const node of this.pendingRemovedFromHost) {
			if (!node.isConnected) {
				node._needsHostRecreate = true;
				node._hostChildSynced = false;
				// Release replaced/removed subtrees from the strong fallback map once
				// flushed so repeated innerHTML updates do not pin old SVG trees forever.
				this.detachedStrongFallback.delete(node.nodeId);
			}
		}
		this.pendingRemovedFromHost.clear();
	}

	/** @internal */
	_hasLiveMutationSink(): boolean {
		return !this.disposed && this.mutationSink !== null;
	}

	/** @internal */
	_needsConnectQueue(): boolean {
		return (
			!this.disposed &&
			Boolean(this.customElementHooks?.onConnected || this._onAdSlotCandidate)
		);
	}

	/** @internal */
	_prepareSubtreeConnected(
		node: VirtualNode,
		connectQueue: VirtualElement[] | null,
	): void {
		this._connectSubtreeNodes(node, connectQueue);
	}

	/** @internal */
	_runSubtreeConnectedCallbacks(connectQueue: VirtualElement[]): void {
		if (!this.disposed && connectQueue.length > 0) {
			for (let i = 0; i < connectQueue.length; i++) {
				const el = connectQueue[i];
				if (!el.isConnected) continue;
				this.customElementHooks?.onConnected?.(el);
				this._onAdSlotCandidate?.(el);
			}
		}
	}

	/** @internal */
	_onSubtreeConnected(node: VirtualNode): void {
		const connectQueue: VirtualElement[] | null = this._needsConnectQueue()
			? []
			: null;
		this._connectSubtreeNodes(node, connectQueue);
		if (connectQueue && connectQueue.length > 0) {
			this._runSubtreeConnectedCallbacks(connectQueue);
		}
	}

	private _connectSubtreeNodes(
		node: VirtualNode,
		connectQueue: VirtualElement[] | null,
	): void {
		if (this.pendingRemovedFromHost.size > 0) {
			this.pendingRemovedFromHost.delete(node);
		}
		this.promoteNodeToConnected(node);
		const isEl = node.nodeType === NODE_TYPE.ELEMENT_NODE;
		const recreate = node._needsHostRecreate;
		if (recreate) {
			node._needsHostRecreate = false;
			if (isEl) {
				const el = node as VirtualElement;
				this._emitMutation({
					kind: 'createElement',
					nodeId: el.nodeId,
					tagName: el.localName,
				});
				for (const k of el.getAttributeNames()) {
					const v = el.getAttribute(k);
					if (v !== null) {
						this._emitMutation({
							kind: 'setAttribute',
							nodeId: el.nodeId,
							name: k,
							value: v,
						});
					}
				}
				if (el._isCustomElementDefined) {
					this._emitMutation({
						kind: 'customElementDefined',
						nodeId: el.nodeId,
					});
				}
			} else if (node.nodeType === NODE_TYPE.TEXT_NODE) {
				this._emitMutation({
					kind: 'createText',
					nodeId: node.nodeId,
					data: (node as VirtualText).data,
				});
			}
		}
		if (isEl) {
			const el = node as VirtualElement;
			if (el._isInLightDocument()) {
				const rawAttrs = (
					el as unknown as { attrs: Map<string, string> | null }
				).attrs;
				if (rawAttrs !== null) {
					const id = rawAttrs.get('id');
					if (id) this._updateIdIndex(el, null, id);
					if (el.localName === 'base' && rawAttrs.has('href')) {
						this._baseElementDirty = true;
					}
				}
			}
			if (!this.disposed) {
				if (recreate) {
					const reconnectHooks = docReconnectHooks.get(this);
					if (reconnectHooks) {
						reconnectHooks.onObserveReconnect?.(el);
						if (el.localName === 'video' || el.localName === 'audio') {
							reconnectHooks.onMediaReconnect?.(el);
						}
					}
				}
				if (connectQueue !== null) {
					// Queue parent before shadow and light descendants so connectedCallback
					// runs in tree order (matching HTML Custom Elements spec & Lit context).
					connectQueue.push(el);
				}
			}
		}
		const children = node._childNodes;
		if (children.length > 0) {
			const emitLive = this._hasLiveMutationSink();
			for (let i = 0; i < children.length; i++) {
				const child = children[i]!;
				const childNeedsAppend =
					recreate || child._needsHostRecreate || !child._hostChildSynced;
				this._connectSubtreeNodes(child, connectQueue);
				if (childNeedsAppend) {
					if (emitLive) {
						this._emitMutation({
							kind: 'append',
							parentId: node.nodeId,
							childId: child.nodeId,
						});
					} else {
						this._layoutMutationVersion++;
					}
					child._hostChildSynced = true;
				}
			}
		}
		if (isEl) {
			const sr = (node as VirtualElement)._vdomShadowRoot;
			if (sr) {
				if (this.pendingRemovedFromHost.size > 0) {
					this.pendingRemovedFromHost.delete(sr);
				}
				this._shadowRoots.add(sr);
				this.promoteNodeToConnected(sr);
				const srRecreate = sr._needsHostRecreate || recreate;
				if (srRecreate) {
					sr._needsHostRecreate = false;
					this._emitMutation({
						kind: 'createElement',
						nodeId: sr.nodeId,
						tagName: '#shadow-root',
					});
					this._emitMutation({
						kind: 'append',
						parentId: node.nodeId,
						childId: sr.nodeId,
					});
					sr._hostChildSynced = true;
				}
				const initialShadowChildren =
					sr._childNodes.length > 0 ? sr._childNodes.slice() : null;
				if (initialShadowChildren) {
					const emitLive = this._hasLiveMutationSink();
					for (let i = 0; i < initialShadowChildren.length; i++) {
						const shadowChild = initialShadowChildren[i]!;
						const shadowChildNeedsAppend =
							srRecreate ||
							shadowChild._needsHostRecreate ||
							!shadowChild._hostChildSynced;
						this._connectSubtreeNodes(shadowChild, connectQueue);
						if (shadowChildNeedsAppend) {
							if (emitLive) {
								this._emitMutation({
									kind: 'append',
									parentId: sr.nodeId,
									childId: shadowChild.nodeId,
								});
							} else {
								this._layoutMutationVersion++;
							}
							shadowChild._hostChildSynced = true;
						}
					}
				}
				if (
					(srRecreate || sr.adoptedStyleSheets.length > 0) &&
					!this.disposed
				) {
					docReconnectHooks.get(this)?.onShadowSheetReconnect?.(sr);
				}
			}
		}
	}

	/** @internal */
	_onSubtreeDisconnected(node: VirtualNode): void {
		const hasSink = this._hasLiveMutationSink();
		this.demoteNodeToDetached(node);
		if (hasSink) {
			this.pendingRemovedFromHost.add(node);
		}
		const isEl = node.nodeType === NODE_TYPE.ELEMENT_NODE;
		if (isEl) {
			const el = node as VirtualElement;
			const rawAttrs = (el as unknown as { attrs: Map<string, string> | null })
				.attrs;
			if (rawAttrs !== null) {
				const id = rawAttrs.get('id');
				if (id) this._updateIdIndex(el, id, null);
				if (
					el.localName === 'base' &&
					(this._baseElement === el || rawAttrs.has('href'))
				) {
					if (this._baseElement === el) this._baseElement = null;
					this._baseElementDirty = true;
				}
			} else if (this._baseElement === el) {
				this._baseElement = null;
				this._baseElementDirty = true;
			}
			if (this._vdomActiveElement === el) {
				this._setActiveElement(null);
				if (!this._suppressHostFocusSync && el.nodeId > 0) {
					this._onFocusChange?.(el.nodeId, false);
				}
			}
			if (this._pointerLockElement === el) {
				this._pointerLockElement = null;
			}
			if (this._fullscreenElement === el) {
				this._fullscreenElement = null;
			}
			if (el._popoverOpen) {
				el._forceHidePopover(true);
			}
			if (!this.disposed) {
				this.customElementHooks?.onDisconnected?.(el);
			}
		}
		const children = node._childNodes;
		if (children.length > 0) {
			for (let i = 0; i < children.length; i++) {
				this._onSubtreeDisconnected(children[i]);
			}
		}
		if (isEl) {
			const sr = (node as VirtualElement)._vdomShadowRoot;
			if (sr) {
				this._shadowRoots.delete(sr);
				this.demoteNodeToDetached(sr);
				if (hasSink) {
					this.pendingRemovedFromHost.add(sr);
				}
				const srChildren = sr._childNodes;
				if (srChildren.length > 0) {
					for (let i = 0; i < srChildren.length; i++) {
						this._onSubtreeDisconnected(srChildren[i]);
					}
				}
			}
		}
	}

	static parseHTMLUnsafe(html: string): VirtualDocument {
		return parseHTMLDocument(String(html ?? ''), 'about:blank');
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.mutationSink = null;
		this.geometryReader = null;
		this.customElementHooks = null;
		this._onElementCreated = null;
		this._onParsedElementsReady = null;
		this._onInsertBatchDone = null;
		this._onInertDocumentCreated = null;
		if (this._templateContentsOwnerDoc) {
			try {
				this._templateContentsOwnerDoc.dispose();
			} catch {
				// Ignore template owner document dispose errors.
			}
			this._templateContentsOwnerDoc = null;
		}
		this._onTitleChange = null;
		this._onAdSlotCandidate = null;
		this._vdomActiveElement = null;
		this._onFocusChange = null;
		this._onValueChange = null;
		this._pointerLockElement = null;
		this._pointerCaptureTargets.clear();
		this._fullscreenElement = null;
		this._onRequestPointerLock = null;
		this._onExitPointerLock = null;
		this._onSetPointerCapture = null;
		this._onReleasePointerCapture = null;
		this._onShadowAdoptedStyleSheetsChange = null;
		this._shadowRoots.clear();
		this._onRequestFullscreen = null;
		this._onExitFullscreen = null;
		this._onScrollTo = null;
		this._onScrollIntoView = null;
		this._windowEventTarget = null;
		this._windowObject = null;
		this._exposedDocument = null;
		this._inertParentDoc = null;
		this._timeline = null;
		this._stackUrlProvider = null;
		this._currentTargetOverride = null;
		this.adoptedStyleSheets.length = 0;
		this._clearListeners();
		if (this._observers) {
			for (const reg of this._observers.slice()) {
				try {
					reg.observer.disconnect();
				} catch {
					// Ignore observer disconnect errors during dispose.
				}
			}
			this._observers = null;
		}
		const cleanupNode = (node: VirtualNode): void => {
			node._clearListeners();
			if (node._observers) {
				for (const reg of node._observers.slice()) {
					try {
						reg.observer.disconnect();
					} catch {
						// Ignore observer disconnect errors during dispose.
					}
				}
				node._observers = null;
			}
		};
		for (const node of this.nodesById.values()) {
			cleanupNode(node);
		}
		for (const ref of this.detachedNodesById.values()) {
			const node = ref.deref();
			if (node) {
				this.detachedRegistry?.unregister(node);
				cleanupNode(node);
			}
		}
		for (const node of this.detachedStrongFallback.values()) {
			cleanupNode(node);
		}
		for (const child of this._childNodes) {
			child._parentNode = null;
			child._prevSibling = null;
			child._nextSibling = null;
			child._childIndex = -1;
			child._connected = false;
		}
		this._childNodes = EMPTY_CHILD_NODES;
		this.idIndex.clear();
		this._bumpSelectorCache();
		this.nodesById.clear();
		this.detachedNodesById.clear();
		this.detachedStrongFallback.clear();
		this._hasUnregisteredDetachedChildren = false;
		this.pendingRemovedFromHost.clear();
		this._baseElement = null;
		this._baseElementDirty = false;
		this._activeObserverCount = 0;
	}
}

function isFormControlTag(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'fieldset' ||
		tag === 'input' ||
		tag === 'object' ||
		tag === 'output' ||
		tag === 'select' ||
		tag === 'textarea'
	);
}

function isFocusableTag(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'iframe' ||
		tag === 'input' ||
		tag === 'select' ||
		tag === 'summary' ||
		tag === 'textarea'
	);
}

function hasUrlScheme(value: string): boolean {
	const len = value.length;
	if (len < 2) return false;
	const first = value.charCodeAt(0) | 32;
	if (first < 97 || first > 122) return false;
	for (let i = 1; i < len; i++) {
		const ch = value.charCodeAt(i);
		if (ch === 58) return true;
		const lower = ch | 32;
		if (
			(lower >= 97 && lower <= 122) ||
			(ch >= 48 && ch <= 57) ||
			ch === 43 ||
			ch === 45 ||
			ch === 46
		) {
			continue;
		}
		return false;
	}
	return false;
}

function resolveElementUrl(
	doc: VirtualDocument | null,
	raw: string | null,
): string {
	if (raw === null) return '';
	const trimmed = raw.trim();
	const base = doc ? doc.baseURI || doc.url : '';
	if (!trimmed) {
		if (base && base !== 'about:blank') {
			return base;
		}
		return '';
	}
	if (hasUrlScheme(trimmed)) {
		try {
			return new URL(trimmed).href;
		} catch {
			// Fall back to resolving against the document base URL when possible.
		}
	}
	if (base && base !== 'about:blank') {
		try {
			return new URL(trimmed, base).href;
		} catch {
			return raw;
		}
	}
	return raw;
}

function nodesToFragment(
	nodes: (VirtualNode | string)[],
	doc: VirtualDocument,
): VirtualNode | null {
	if (nodes.length === 0) return null;
	if (nodes.length === 1) {
		const single = nodes[0];
		return typeof single === 'string' ? doc.createTextNode(single) : single;
	}
	const frag = doc.createDocumentFragment();
	for (const item of nodes) {
		frag.appendChild(
			typeof item === 'string' ? doc.createTextNode(item) : item,
		);
	}
	return frag;
}

function precedesInTreeOrder(a: VirtualNode, b: VirtualNode): boolean {
	if (a === b) return false;
	const ancA: VirtualNode[] = [];
	let cur: VirtualNode | null = a;
	while (cur) {
		ancA.push(cur);
		cur = cur.parentNode;
	}
	const ancB: VirtualNode[] = [];
	cur = b;
	while (cur) {
		ancB.push(cur);
		cur = cur.parentNode;
	}
	let iA = ancA.length - 1;
	let iB = ancB.length - 1;
	if (ancA[iA] !== ancB[iB]) return false;
	while (iA > 0 && iB > 0 && ancA[iA - 1] === ancB[iB - 1]) {
		iA--;
		iB--;
	}
	if (iA === 0) return true;
	if (iB === 0) return false;
	return ancA[iA - 1]._childIndex < ancB[iB - 1]._childIndex;
}

function parseOrigin(url: string): string {
	let start: number;
	if (url.startsWith('https://')) start = 8;
	else if (url.startsWith('http://')) start = 7;
	else start = 0;
	if (start > 0) {
		const len = url.length;
		let i = start;
		let lastLabelStart = start;
		let prevDot = false;
		let ok = true;
		while (i < len) {
			const c = url.charCodeAt(i);
			if (c === 47 || c === 63 || c === 35) break;
			if (c === 46) {
				if (i === start || prevDot) {
					ok = false;
					break;
				}
				prevDot = true;
				lastLabelStart = i + 1;
				i++;
				continue;
			}
			if (
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				(c === 45 && i > start && !prevDot)
			) {
				prevDot = false;
				i++;
				continue;
			}
			ok = false;
			break;
		}
		if (ok && i > start && !prevDot) {
			const lastFirst = url.charCodeAt(lastLabelStart);
			if (lastFirst >= 97 && lastFirst <= 122) {
				const puny = url.indexOf('xn--', start);
				if (puny === -1 || puny >= i) {
					return i === len ? url : url.slice(0, i);
				}
			}
		}
	}
	if (!url || url === 'about:blank' || url.indexOf(':') === -1) return 'null';
	try {
		const parsed = new URL(url);
		return parsed.origin === 'null' ? 'null' : parsed.origin;
	} catch {
		return 'null';
	}
}

const NON_WS_TEXT_RE = /[^\t\n\v\f\r \u00a0\ufeff]/;

function hasNonWhitespaceText(s: string): boolean {
	const len = s.length;
	if (len > 16) return NON_WS_TEXT_RE.test(s);
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c > 0x20 && c !== 0xa0 && c !== 0xfeff) return true;
		if (c < 0x09 || (c > 0x0d && c < 0x20)) return true;
	}
	return false;
}

function collectText(node: VirtualNode): string {
	const kids = node._childNodes;
	const len = kids.length;
	if (len === 0) return '';
	if (len === 1) {
		const only = kids[0];
		if (only instanceof VirtualText || only.nodeType === 4) {
			return (only as VirtualText | VirtualCDATASection).data;
		}
		if (only instanceof VirtualElement) return collectText(only);
		return '';
	}
	let out = '';
	for (let i = 0; i < len; i++) {
		const child = kids[i];
		if (child instanceof VirtualText || child.nodeType === 4) {
			const d = (child as VirtualText | VirtualCDATASection).data;
			if (d.length > 0) out += d;
		} else if (child instanceof VirtualElement) {
			const sub = collectText(child);
			if (sub.length > 0) out += sub;
		}
	}
	return out;
}

function replaceWithText(node: VirtualNode, value: string): void {
	const textStr = String(value);
	const children = node._childNodes;
	const doc = node._getOwningDocument();
	if (children.length === 0 && textStr.length === 0) return;
	// Skip remove/re-insert and cache invalidation on identical single-text writes
	// when no MutationObserver is watching for childList replacement records.
	if (
		children.length === 1 &&
		children[0].nodeType === NODE_TYPE.TEXT_NODE &&
		(children[0] as VirtualText).data === textStr &&
		doc._activeObserverCount === 0
	) {
		return;
	}
	if (children.length === 0 && doc._activeObserverCount === 0) {
		const textNode = doc.createTextNode(textStr);
		textNode._parentNode = node;
		textNode._childIndex = 0;
		node._childNodes = [textNode];
		if (node._connected) {
			textNode._connected = true;
			doc._emitMutation({
				kind: 'append',
				parentId: node.nodeId,
				childId: textNode.nodeId,
			});
			textNode._hostChildSynced = true;
			if (node instanceof VirtualElement && node.localName === 'title') {
				doc._notifyTitleMaybeChanged();
			}
		}
		return;
	}
	const obsActive = doc._activeObserverCount > 0;
	const removed = obsActive ? children.slice() : children;
	const wasConnected = node.isConnected;
	let removedElement = false;

	for (let i = 0; i < removed.length; i++) {
		const child = removed[i];
		if (child.nodeType === NODE_TYPE.ELEMENT_NODE) removedElement = true;
		child._parentNode = null;
		child._prevSibling = null;
		child._nextSibling = null;
		child._childIndex = -1;
		if (wasConnected) {
			doc._onSubtreeDisconnected(child);
			doc._emitMutation({
				kind: 'remove',
				parentId: node.nodeId,
				childId: child.nodeId,
			});
		} else if (doc._isPendingRemovedFromHost(node)) {
			doc._emitMutation({
				kind: 'remove',
				parentId: node.nodeId,
				childId: child.nodeId,
			});
		}
	}
	node._childNodes = EMPTY_CHILD_NODES;
	if (removedElement) doc._bumpSelectorCache();

	let added: VirtualNode[] | null = null;
	if (textStr.length > 0) {
		const textNode = doc.createTextNode(textStr);
		textNode._parentNode = node;
		textNode._childIndex = 0;
		node._childNodes = [textNode];
		if (obsActive) added = [textNode];
		if (wasConnected) {
			textNode._connected = true;
			doc._emitMutation({
				kind: 'append',
				parentId: node.nodeId,
				childId: textNode.nodeId,
			});
			textNode._hostChildSynced = true;
		}
	}

	if (
		node instanceof VirtualElement &&
		node.localName === 'title' &&
		wasConnected
	) {
		doc._notifyTitleMaybeChanged();
	}

	if (obsActive && (removed.length > 0 || added !== null)) {
		notifyObservers(node, {
			type: 'childList',
			target: node,
			addedNodes: added ?? [],
			removedNodes: removed,
			previousSibling: null,
			nextSibling: null,
			attributeName: null,
			oldValue: null,
		});
	}
}

function isSimpleIdentChar(c: number): boolean {
	return (
		(c >= 97 && c <= 122) ||
		(c >= 65 && c <= 90) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 45
	);
}

const simpleSelectorOut: { kind: 1 | 2 | 3 | 4; value: string } = {
	kind: 1,
	value: '',
};
const queryScratchStack: VirtualElement[] = [];
let queryScratchInUse = false;

// Fast classifier: 1 = #id, 2 = .class, 3 = tag (lowercased unless preserveCase), 4 = '*'.
// Callers must read kind and value before invoking classifySimpleSelector again.
function classifySimpleSelector(
	selector: string,
	preserveCase = false,
): { kind: 1 | 2 | 3 | 4; value: string } | null {
	const len = selector.length;
	if (len === 0) return null;
	const first = selector.charCodeAt(0);
	if (len === 1 && first === 42) {
		simpleSelectorOut.kind = 4;
		simpleSelectorOut.value = '*';
		return simpleSelectorOut;
	}
	if (first === 35 || first === 46) {
		if (len < 2) return null;
		const c1 = selector.charCodeAt(1);
		if (!isSimpleIdentChar(c1)) return null;
		for (let i = 2; i < len; i++) {
			if (!isSimpleIdentChar(selector.charCodeAt(i))) return null;
		}
		simpleSelectorOut.kind = first === 35 ? 1 : 2;
		simpleSelectorOut.value = selector.slice(1);
		return simpleSelectorOut;
	}
	if ((first >= 97 && first <= 122) || (first >= 65 && first <= 90)) {
		let hasUpper = first >= 65 && first <= 90;
		for (let i = 1; i < len; i++) {
			const c = selector.charCodeAt(i);
			if (c >= 65 && c <= 90) {
				hasUpper = true;
			} else if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) {
				return null;
			}
		}
		simpleSelectorOut.kind = 3;
		simpleSelectorOut.value =
			hasUpper && !preserveCase ? selector.toLowerCase() : selector;
		return simpleSelectorOut;
	}
	return null;
}

function getDetachedAttrMatches(
	root: VirtualElement,
	subject: ReturnType<typeof parseSelectorList>[number]['compounds'][number],
): VirtualElement[] | null {
	const attrDoc = root._ownerDocument;
	if (attrDoc === null) return null;
	if (
		subject.ids.length !== 0 ||
		subject.classes.length !== 0 ||
		subject.pseudos.length !== 0 ||
		subject.attrs.length !== 1
	) {
		return null;
	}
	const attr = subject.attrs[0];
	if (
		attr.caseInsensitive ||
		(attr.rawName !== undefined && attr.rawName !== attr.name) ||
		attr.name === 'style' ||
		(attr.operator !== null && (attr.operator !== '=' || attr.value === null))
	) {
		return null;
	}
	const attrKey =
		attr.operator === null ? attr.name : attr.name + '\0' + attr.value!;
	const attrName = attr.name;
	const attrVal = attr.operator === '=' ? attr.value : null;
	let dCache = attrDoc._detachedAttrCache;
	if (dCache === null) {
		dCache = new WeakMap();
		attrDoc._detachedAttrCache = dCache;
	}
	let entry = dCache.get(root);
	if (
		entry === undefined ||
		entry.childVer !== attrDoc._detachedChildVersion ||
		entry.attrVer !== attrDoc._detachedAttrVersion
	) {
		entry = {
			childVer: attrDoc._detachedChildVersion,
			attrVer: attrDoc._detachedAttrVersion,
			entries: new Map(),
		};
		dCache.set(root, entry);
	}
	const cached = entry.entries.get(attrKey);
	if (cached !== undefined) return cached;
	if (entry.entries.size >= 64) return null;
	const out: VirtualElement[] = [];
	const rootKids = root._childNodes;
	const useScratch = !queryScratchInUse;
	const stack = useScratch ? queryScratchStack : [];
	if (useScratch) queryScratchInUse = true;
	try {
		for (let i = rootKids.length - 1; i >= 0; i--) {
			const c = rootKids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
				stack.push(c as VirtualElement);
		}
		while (stack.length > 0) {
			const el = stack.pop()!;
			const rawAttrs = (el as unknown as { attrs: Map<string, string> | null })
				.attrs;
			if (rawAttrs !== null) {
				const cur = rawAttrs.get(attrName);
				if (cur !== undefined && (attrVal === null || cur === attrVal)) {
					out.push(el);
				}
			}
			const children = el._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
					stack.push(c as VirtualElement);
				}
			}
		}
	} finally {
		if (useScratch) {
			stack.length = 0;
			queryScratchInUse = false;
		}
	}
	entry.entries.set(attrKey, out);
	attrDoc._attrQueryNames.add(attrName);
	return out;
}

function storeSingleSelectorCache(
	doc: VirtualDocument,
	root: VirtualNode,
	sel: string,
	parsed: ReturnType<typeof parseSelectorList>,
	result: VirtualElement | null,
	detVer: number,
): void {
	if (sel.length > 256 || parsed.length === 0) return;
	const attrNames: string[] = [];
	if (!canCacheSelectorList(parsed, attrNames)) return;
	for (let a = 0; a < attrNames.length; a++) {
		doc._attrQueryNames.add(attrNames[a]);
	}
	let rCache = doc._singleSelectorResultCache;
	if (rCache === null) {
		rCache = new WeakMap();
		doc._singleSelectorResultCache = rCache;
	}
	let entry = rCache.get(root);
	if (
		entry === undefined ||
		entry.tagVer !== doc._tagCacheVersion ||
		entry.classVer !== doc._classCacheVersion ||
		entry.idVer !== doc._fragmentIdCacheVer ||
		entry.attrVer !== doc._attrQueryVersion ||
		entry.detVer !== detVer
	) {
		entry = {
			tagVer: doc._tagCacheVersion,
			classVer: doc._classCacheVersion,
			idVer: doc._fragmentIdCacheVer,
			attrVer: doc._attrQueryVersion,
			detVer,
			entries: new Map(),
		};
		rCache.set(root, entry);
	}
	if (entry.entries.size < 64) {
		entry.entries.set(sel, result);
	}
}

function querySelectorIn(
	root: VirtualNode,
	selector: string,
): VirtualElement | null {
	const sel = String(selector);
	const isXmlDoc =
		(root.nodeType === NODE_TYPE.DOCUMENT_NODE
			? (root as VirtualDocument)
			: root._ownerDocument
		)?._isXML === true;
	const simple = classifySimpleSelector(sel, true);
	if (simple !== null) {
		const kind = simple.kind;
		const val = simple.value;
		if (kind === 1) {
			if (root instanceof VirtualDocument) {
				const list = root._getIdMatches(val);
				return list && list.length > 0 ? list[0] : null;
			}
			const doc = root.ownerDocument;
			if (doc && root._isInLightDocument()) {
				const list = doc._getIdMatches(val);
				if (!list || list.length === 0) return null;
				for (let i = 0; i < list.length; i++) {
					const el = list[i];
					if (isStrictDescendant(root, el)) return el;
				}
				return null;
			}
		} else if (kind === 2 || kind === 3) {
			if (root instanceof VirtualDocument) {
				const cache = kind === 2 ? root._classQueryCache : root._tagQueryCache;
				const cached = cache.get(val);
				if (cached !== undefined) return cached.length > 0 ? cached[0] : null;
				// Fall through to early-return DFS on cold cache hit instead of
				// scanning the whole document via getElementsBy*In().
			} else {
				if (root._childNodes.length === 0) return null;
				const found = getElementDocCachedFirst(root, kind, val);
				if (found !== undefined) return found;
			}
		}
		const kids = root._childNodes;
		if (kids.length === 0) return null;
		const detDoc =
			root.nodeType !== NODE_TYPE.DOCUMENT_NODE && sel.length <= 256
				? root._ownerDocument
				: null;
		const detVer =
			detDoc !== null
				? detDoc._detachedChildVersion +
					detDoc._detachedClassVersion * 1000003 +
					detDoc._detachedAttrVersion * 1000033
				: 0;
		if (detDoc !== null) {
			const sCache = detDoc._singleSelectorResultCache;
			if (sCache !== null) {
				const entry = sCache.get(root);
				if (
					entry !== undefined &&
					entry.tagVer === detDoc._tagCacheVersion &&
					entry.classVer === detDoc._classCacheVersion &&
					entry.idVer === detDoc._fragmentIdCacheVer &&
					entry.attrVer === detDoc._attrQueryVersion &&
					entry.detVer === detVer
				) {
					const hit = entry.entries.get(sel);
					if (hit !== undefined) return hit;
				}
			}
		}
		const storeDetSingle = (result: VirtualElement | null): void => {
			if (detDoc === null) return;
			let sCache = detDoc._singleSelectorResultCache;
			if (sCache === null) {
				sCache = new WeakMap();
				detDoc._singleSelectorResultCache = sCache;
			}
			let entry = sCache.get(root);
			if (
				entry === undefined ||
				entry.tagVer !== detDoc._tagCacheVersion ||
				entry.classVer !== detDoc._classCacheVersion ||
				entry.idVer !== detDoc._fragmentIdCacheVer ||
				entry.attrVer !== detDoc._attrQueryVersion ||
				entry.detVer !== detVer
			) {
				entry = {
					tagVer: detDoc._tagCacheVersion,
					classVer: detDoc._classCacheVersion,
					idVer: detDoc._fragmentIdCacheVer,
					attrVer: detDoc._attrQueryVersion,
					detVer,
					entries: new Map(),
				};
				sCache.set(root, entry);
			}
			if (entry.entries.size >= 64) entry.entries.clear();
			entry.entries.set(sel, result);
		};
		const useScratch = !queryScratchInUse;
		const stack = useScratch ? queryScratchStack : [];
		if (useScratch) queryScratchInUse = true;
		try {
			for (let i = kids.length - 1; i >= 0; i--) {
				const c = kids[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
					stack.push(c as VirtualElement);
			}
			while (stack.length > 0) {
				const el = stack.pop()!;
				if (
					kind === 4 ||
					(kind === 1 && el.id === val) ||
					(kind === 2 && el.hasClass(val)) ||
					(kind === 3 &&
						(el.localName === val ||
							(!isXmlDoc &&
								el.localName.length === val.length &&
								(el.localName.charCodeAt(0) | 32) ===
									(val.charCodeAt(0) | 32) &&
								el.localName.toLowerCase() === val)))
				) {
					storeDetSingle(el);
					return el;
				}
				const children = el._childNodes;
				for (let i = children.length - 1; i >= 0; i--) {
					const c = children[i];
					if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
						stack.push(c as VirtualElement);
					}
				}
			}
			if ((kind === 2 || kind === 3) && root instanceof VirtualDocument) {
				const cache = kind === 2 ? root._classQueryCache : root._tagQueryCache;
				if (cache.size < 256) cache.set(val, []);
			}
			storeDetSingle(null);
			return null;
		} finally {
			if (useScratch) {
				stack.length = 0;
				queryScratchInUse = false;
			}
		}
	}
	const cacheDoc =
		root.nodeType === NODE_TYPE.DOCUMENT_NODE
			? (root as VirtualDocument)
			: root._ownerDocument;
	const cacheDetVer =
		cacheDoc !== null &&
		root.nodeType !== NODE_TYPE.DOCUMENT_NODE &&
		!(root as VirtualElement)._isInLightDocument()
			? cacheDoc._detachedChildVersion +
				cacheDoc._detachedClassVersion * 1000003 +
				cacheDoc._detachedAttrVersion * 1000033
			: 0;
	if (cacheDoc !== null && sel.length <= 256) {
		const sCache = cacheDoc._singleSelectorResultCache;
		if (sCache !== null) {
			const entry = sCache.get(root);
			if (
				entry !== undefined &&
				entry.tagVer === cacheDoc._tagCacheVersion &&
				entry.classVer === cacheDoc._classCacheVersion &&
				entry.idVer === cacheDoc._fragmentIdCacheVer &&
				entry.attrVer === cacheDoc._attrQueryVersion &&
				entry.detVer === cacheDetVer
			) {
				const hit = entry.entries.get(sel);
				if (hit !== undefined) return hit;
			}
		}
		const rCache = cacheDoc._selectorResultCache;
		if (rCache !== null) {
			const entries = rCache.get(root);
			if (entries !== undefined) {
				const hit = entries.get(sel);
				if (
					hit !== undefined &&
					hit.tagVer === cacheDoc._tagCacheVersion &&
					hit.detVer === cacheDetVer &&
					((hit.depMask & 1) === 0 ||
						hit.classVer === cacheDoc._classCacheVersion) &&
					((hit.depMask & 2) === 0 ||
						hit.idVer === cacheDoc._fragmentIdCacheVer) &&
					((hit.depMask & 4) === 0 ||
						hit.attrVer === cacheDoc._attrQueryVersion)
				) {
					return hit.result.length > 0 ? hit.result[0] : null;
				}
			}
		}
	}
	const parsed = parseSelectorList(sel);
	const kids = root._childNodes;
	if (kids.length === 0) return null;
	const scopeRoot: SelectorElement | null =
		root instanceof VirtualElement
			? root
			: root instanceof VirtualDocument
				? root.documentElement
				: null;
	if (parsed.length === 1) {
		const doc =
			root instanceof VirtualDocument
				? root
				: root instanceof VirtualElement && root._isInLightDocument()
					? root.ownerDocument
					: null;
		if (
			doc === null &&
			root instanceof VirtualElement &&
			parsed[0].compounds.length === 1
		) {
			const subject = parsed[0].compounds[0];
			const list = getDetachedAttrMatches(root, subject);
			if (list !== null) {
				const tag = subject.tag;
				if (tag === null) return list.length > 0 ? list[0] : null;
				for (let i = 0; i < list.length; i++) {
					if (list[i].localName === tag) return list[i];
				}
				return null;
			}
		}
		if (doc !== null) {
			const subject = parsed[0].compounds[0];
			if (
				parsed[0].compounds.length === 1 &&
				subject.ids.length === 0 &&
				subject.classes.length === 0 &&
				subject.pseudos.length === 0 &&
				subject.attrs.length === 1
			) {
				const attr = subject.attrs[0];
				if (
					!attr.caseInsensitive &&
					(attr.rawName === undefined || attr.rawName === attr.name) &&
					attr.name !== 'style' &&
					(attr.operator === null ||
						(attr.operator === '=' && attr.value !== null))
				) {
					const attrKey =
						attr.operator === null ? attr.name : attr.name + '\0' + attr.value!;
					const cached = doc._attrQueryCache.get(attrKey);
					if (cached !== undefined) {
						const tag = subject.tag;
						if (root instanceof VirtualDocument) {
							if (tag === null) return cached.length > 0 ? cached[0] : null;
							for (let i = 0; i < cached.length; i++) {
								if (cached[i].localName === tag) return cached[i];
							}
							return null;
						}
						for (let i = 0; i < cached.length; i++) {
							const el = cached[i];
							if (
								(tag === null || el.localName === tag) &&
								isStrictDescendant(root, el)
							)
								return el;
						}
						return null;
					}
					if (doc._attrQueryCache.size < 256) {
						const docKids = doc._childNodes;
						const out: VirtualElement[] = [];
						const useScratch = !queryScratchInUse;
						const stack = useScratch ? queryScratchStack : [];
						if (useScratch) queryScratchInUse = true;
						const attrName = attr.name;
						const attrVal = attr.operator === '=' ? attr.value : null;
						try {
							for (let i = docKids.length - 1; i >= 0; i--) {
								const c = docKids[i];
								if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
									stack.push(c as VirtualElement);
							}
							while (stack.length > 0) {
								const el = stack.pop()!;
								const rawAttrs = (
									el as unknown as { attrs: Map<string, string> | null }
								).attrs;
								if (rawAttrs !== null) {
									const cur = rawAttrs.get(attrName);
									if (
										cur !== undefined &&
										(attrVal === null || cur === attrVal)
									) {
										out.push(el);
									}
								}
								const children = el._childNodes;
								for (let i = children.length - 1; i >= 0; i--) {
									const c = children[i];
									if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
										stack.push(c as VirtualElement);
									}
								}
							}
						} finally {
							if (useScratch) {
								stack.length = 0;
								queryScratchInUse = false;
							}
						}
						doc._attrQueryCache.set(attrKey, out);
						doc._attrQueryNames.add(attrName);
						const tag = subject.tag;
						if (root instanceof VirtualDocument) {
							if (tag === null) return out.length > 0 ? out[0] : null;
							for (let i = 0; i < out.length; i++) {
								if (out[i].localName === tag) return out[i];
							}
							return null;
						}
						for (let i = 0; i < out.length; i++) {
							const el = out[i];
							if (
								(tag === null || el.localName === tag) &&
								isStrictDescendant(root, el)
							) {
								return el;
							}
						}
						return null;
					}
				}
			}
		}
	}
	if (root instanceof VirtualDocument && parsed.length === 1) {
		const subject = parsed[0].compounds[0];
		let candidates: readonly VirtualElement[] | null = null;
		if (subject.ids.length > 0) {
			const idList = root._getIdMatches(subject.ids[0]);
			candidates = idList ?? [];
		} else {
			const classes = subject.classes;
			for (let i = 0; i < classes.length; i++) {
				const cached = root._classQueryCache.get(classes[i]);
				if (cached !== undefined) {
					if (cached.length === 0) return null;
					if (candidates === null || cached.length < candidates.length) {
						candidates = cached;
						if (candidates.length === 1) break;
					}
				}
			}
			if (
				(candidates === null || candidates.length > 1) &&
				subject.tag !== null
			) {
				const tagCached = root._tagQueryCache.get(subject.tag);
				if (tagCached !== undefined) {
					if (tagCached.length === 0) return null;
					if (candidates === null || tagCached.length < candidates.length) {
						candidates = tagCached;
					}
				}
			}
			if (
				(candidates === null || candidates.length > 1) &&
				subject.attrs.length > 0 &&
				root._attrQueryCache.size > 0
			) {
				const attrs = subject.attrs;
				for (let i = 0; i < attrs.length; i++) {
					const attr = attrs[i];
					if (
						!attr.caseInsensitive &&
						attr.name !== 'style' &&
						(attr.operator === null ||
							(attr.operator === '=' && attr.value !== null))
					) {
						const attrKey =
							attr.operator === null
								? attr.name
								: attr.name + '\0' + attr.value!;
						const attrCached = root._attrQueryCache.get(attrKey);
						if (attrCached !== undefined) {
							if (attrCached.length === 0) return null;
							if (
								candidates === null ||
								attrCached.length < candidates.length
							) {
								candidates = attrCached;
								if (candidates.length === 1) break;
							}
						}
					}
				}
			}
		}
		if (candidates !== null) {
			for (let i = 0; i < candidates.length; i++) {
				const el = candidates[i];
				if (matchesParsedList(el, parsed, scopeRoot)) {
					if (cacheDoc !== null) {
						storeSingleSelectorCache(
							cacheDoc,
							root,
							sel,
							parsed,
							el,
							cacheDetVer,
						);
					}
					return el;
				}
			}
			if (cacheDoc !== null) {
				storeSingleSelectorCache(
					cacheDoc,
					root,
					sel,
					parsed,
					null,
					cacheDetVer,
				);
			}
			return null;
		}
	}
	const useScratch = !queryScratchInUse;
	const stack = useScratch ? queryScratchStack : [];
	if (useScratch) queryScratchInUse = true;
	try {
		for (let i = kids.length - 1; i >= 0; i--) {
			const c = kids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
				stack.push(c as VirtualElement);
		}
		while (stack.length > 0) {
			const el = stack.pop()!;
			if (matchesParsedList(el, parsed, scopeRoot)) {
				if (cacheDoc !== null) {
					storeSingleSelectorCache(
						cacheDoc,
						root,
						sel,
						parsed,
						el,
						cacheDetVer,
					);
				}
				return el;
			}
			const children = el._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
					stack.push(c as VirtualElement);
				}
			}
		}
		if (cacheDoc !== null) {
			storeSingleSelectorCache(cacheDoc, root, sel, parsed, null, cacheDetVer);
		}
		return null;
	} finally {
		if (useScratch) {
			stack.length = 0;
			queryScratchInUse = false;
		}
	}
}

function isSimpleTagOrClassList(
	selectors: ReturnType<typeof parseSelectorList>,
): boolean {
	if (selectors.length === 0) return false;
	for (let i = 0; i < selectors.length; i++) {
		const s = selectors[i];
		if (s.compounds.length !== 1) return false;
		const c = s.compounds[0];
		if (c.ids.length !== 0 || c.attrs.length !== 0 || c.pseudos.length !== 0) {
			return false;
		}
		if (c.tag !== null && c.classes.length === 0) continue;
		if (c.tag === null && c.classes.length > 0) continue;
		return false;
	}
	return true;
}

function collectSimpleIsWhereUnion(
	root: VirtualNode,
	selectors: ReturnType<typeof parseSelectorList>,
): VirtualElement[] | null {
	if (!isSimpleTagOrClassList(selectors)) return null;
	if (selectors.length === 1) {
		const c = selectors[0].compounds[0];
		return c.tag !== null
			? getElementsByTagNameIn(root, c.tag)
			: getElementsByClassNameIn(
					root,
					c.classes.length === 1 ? c.classes[0] : joinSpace(c.classes),
				);
	}
	const seen = new Set<VirtualElement>();
	const out: VirtualElement[] = [];
	for (let i = 0; i < selectors.length; i++) {
		const c = selectors[i].compounds[0];
		const list =
			c.tag !== null
				? getElementsByTagNameIn(root, c.tag)
				: getElementsByClassNameIn(
						root,
						c.classes.length === 1 ? c.classes[0] : joinSpace(c.classes),
					);
		for (let j = 0; j < list.length; j++) {
			const el = list[j];
			if (!seen.has(el)) {
				seen.add(el);
				out.push(el);
			}
		}
	}
	if (out.length > 1) {
		let sorted = true;
		for (let i = 1; i < out.length; i++) {
			if (!(out[i - 1].compareDocumentPosition(out[i]) & 4)) {
				sorted = false;
				break;
			}
		}
		if (!sorted) {
			out.sort((a, b) => {
				if (a === b) return 0;
				return a.compareDocumentPosition(b) & 4 ? -1 : 1;
			});
		}
	}
	return out;
}

function canCacheSelectorList(
	selectors: ReturnType<typeof parseSelectorList>,
	attrNames: string[] | null,
): boolean {
	if (selectors.length === 0) return false;
	for (let p = 0; p < selectors.length; p++) {
		const compounds = selectors[p].compounds;
		for (let c = 0; c < compounds.length; c++) {
			const comp = compounds[c];
			for (let a = 0; a < comp.attrs.length; a++) {
				const name = comp.attrs[a].name;
				if (name === 'style') return false;
				if (attrNames !== null) attrNames.push(name);
			}
			for (let ps = 0; ps < comp.pseudos.length; ps++) {
				const pseudo = comp.pseudos[ps];
				switch (pseudo.kind) {
					case 'first-child':
					case 'last-child':
					case 'only-child':
					case 'first-of-type':
					case 'last-of-type':
					case 'only-of-type':
					case 'nth-of-type':
					case 'nth-last-of-type':
					case 'scope':
						break;
					case 'nth-child':
					case 'nth-last-child':
						if (pseudo.of && !canCacheSelectorList(pseudo.of, attrNames)) {
							return false;
						}
						break;
					case 'is':
					case 'where':
					case 'not':
					case 'has':
						if (!canCacheSelectorList(pseudo.selectors, attrNames)) {
							return false;
						}
						break;
					default:
						// Exclude dynamic state pseudos (:hover, :focus, :checked, etc.)
						// and :empty (text-node mutations do not bump selector cache versions).
						return false;
				}
			}
		}
	}
	return true;
}

function selectorDepMask(
	selectors: ReturnType<typeof parseSelectorList>,
): number {
	let mask = 0;
	for (let p = 0; p < selectors.length; p++) {
		const compounds = selectors[p].compounds;
		for (let c = 0; c < compounds.length; c++) {
			const comp = compounds[c];
			if (comp.classes.length > 0) mask |= 1;
			if (comp.ids.length > 0) mask |= 2;
			for (let a = 0; a < comp.attrs.length; a++) {
				const name = comp.attrs[a].name;
				if (name === 'class') mask |= 1;
				else if (name === 'id') mask |= 2;
				else mask |= 4;
			}
			for (let ps = 0; ps < comp.pseudos.length; ps++) {
				const pseudo = comp.pseudos[ps];
				if (
					(pseudo.kind === 'nth-child' || pseudo.kind === 'nth-last-child') &&
					pseudo.of
				) {
					mask |= selectorDepMask(pseudo.of);
				} else if (
					pseudo.kind === 'is' ||
					pseudo.kind === 'where' ||
					pseudo.kind === 'not' ||
					pseudo.kind === 'has'
				) {
					mask |= selectorDepMask(pseudo.selectors);
				}
			}
		}
	}
	return mask;
}

function storeCombinatorSelectorCache(
	doc: VirtualDocument,
	root: VirtualNode,
	sel: string,
	parsed: ReturnType<typeof parseSelectorList>,
	out: VirtualElement[],
	detVer: number,
): void {
	if (sel.length > 256 || parsed.length === 0) return;
	const attrNames: string[] = [];
	if (!canCacheSelectorList(parsed, attrNames)) return;
	for (let a = 0; a < attrNames.length; a++) {
		doc._attrQueryNames.add(attrNames[a]);
	}
	let rCache = doc._selectorResultCache;
	if (rCache === null) {
		rCache = new WeakMap();
		doc._selectorResultCache = rCache;
	}
	let entries = rCache.get(root);
	if (entries === undefined) {
		entries = new Map();
		rCache.set(root, entries);
	}
	if (entries.has(sel) || entries.size < 64) {
		entries.set(sel, {
			tagVer: doc._tagCacheVersion,
			classVer: doc._classCacheVersion,
			idVer: doc._fragmentIdCacheVer,
			attrVer: doc._attrQueryVersion,
			detVer,
			depMask: selectorDepMask(parsed),
			result: out.slice(),
		});
	}
}

function querySelectorAllIn(
	root: VirtualNode,
	selector: string,
): VirtualElement[] {
	const sel = String(selector);
	const isXmlDoc =
		(root.nodeType === NODE_TYPE.DOCUMENT_NODE
			? (root as VirtualDocument)
			: root._ownerDocument
		)?._isXML === true;
	const simple = classifySimpleSelector(sel, true);
	if (simple !== null) {
		const kind = simple.kind;
		const val = simple.value;
		if (kind === 1) {
			if (root instanceof VirtualDocument) {
				const list = root._getIdMatches(val);
				return list && list.length > 0 ? list.slice() : [];
			}
			const doc = root.ownerDocument;
			if (doc && root._isInLightDocument()) {
				const list = doc._getIdMatches(val);
				if (!list || list.length === 0) return [];
				const out: VirtualElement[] = [];
				for (let i = 0; i < list.length; i++) {
					const el = list[i];
					if (isStrictDescendant(root, el)) out.push(el);
				}
				return out;
			}
		} else if (kind === 2 || kind === 3) {
			if (root.nodeType === NODE_TYPE.DOCUMENT_NODE) {
				const doc = root as VirtualDocument;
				const cache = kind === 2 ? doc._classQueryCache : doc._tagQueryCache;
				const cached = cache.get(val);
				if (cached !== undefined) return cached.slice();
				return kind === 2
					? getElementsByClassNameIn(doc, val)
					: getElementsByTagNameIn(doc, val);
			}
			if (root._childNodes.length === 0) return [];
			return kind === 2
				? getElementsByClassNameIn(root, val)
				: getElementsByTagNameIn(root, val);
		} else if (kind === 4 && root.nodeType !== NODE_TYPE.DOCUMENT_NODE) {
			if (root._childNodes.length === 0) return [];
			return getElementsByTagNameIn(root, '*');
		}
		const kids = root._childNodes;
		if (kids.length === 0) return [];
		const detIdDoc =
			kind === 1 &&
			root.nodeType !== NODE_TYPE.DOCUMENT_NODE &&
			sel.length <= 256
				? root._ownerDocument
				: null;
		const detIdVer =
			detIdDoc !== null
				? detIdDoc._detachedChildVersion +
					detIdDoc._detachedClassVersion * 1000003 +
					detIdDoc._detachedAttrVersion * 1000033
				: 0;
		if (detIdDoc !== null) {
			const rCache = detIdDoc._selectorResultCache;
			if (rCache !== null) {
				const entries = rCache.get(root);
				if (entries !== undefined) {
					const hit = entries.get(sel);
					if (
						hit !== undefined &&
						hit.tagVer === detIdDoc._tagCacheVersion &&
						hit.detVer === detIdVer &&
						hit.idVer === detIdDoc._fragmentIdCacheVer
					) {
						return hit.result.slice();
					}
				}
			}
		}
		const out: VirtualElement[] = [];
		const useScratch = !queryScratchInUse;
		const stack = useScratch ? queryScratchStack : [];
		if (useScratch) queryScratchInUse = true;
		try {
			for (let i = kids.length - 1; i >= 0; i--) {
				const c = kids[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
					stack.push(c as VirtualElement);
			}
			while (stack.length > 0) {
				const el = stack.pop()!;
				if (kind === 4 || (kind === 1 && el.id === val)) {
					out.push(el);
				}
				const children = el._childNodes;
				for (let i = children.length - 1; i >= 0; i--) {
					const c = children[i];
					if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
						stack.push(c as VirtualElement);
					}
				}
			}
			if (detIdDoc !== null) {
				let rCache = detIdDoc._selectorResultCache;
				if (rCache === null) {
					rCache = new WeakMap();
					detIdDoc._selectorResultCache = rCache;
				}
				let entries = rCache.get(root);
				if (entries === undefined) {
					entries = new Map();
					rCache.set(root, entries);
				}
				if (entries.size >= 64) entries.clear();
				entries.set(sel, {
					tagVer: detIdDoc._tagCacheVersion,
					classVer: detIdDoc._classCacheVersion,
					idVer: detIdDoc._fragmentIdCacheVer,
					attrVer: detIdDoc._attrQueryVersion,
					detVer: detIdVer,
					depMask: 2,
					result: out.slice(),
				});
			}
			return out;
		} finally {
			if (useScratch) {
				stack.length = 0;
				queryScratchInUse = false;
			}
		}
	}
	const cacheDoc =
		root.nodeType === NODE_TYPE.DOCUMENT_NODE
			? (root as VirtualDocument)
			: root._ownerDocument;
	const cacheDetVer =
		cacheDoc !== null &&
		root.nodeType !== NODE_TYPE.DOCUMENT_NODE &&
		!(root as VirtualElement)._isInLightDocument()
			? cacheDoc._detachedChildVersion +
				cacheDoc._detachedClassVersion * 1000003 +
				cacheDoc._detachedAttrVersion * 1000033
			: 0;
	if (cacheDoc !== null && sel.length <= 256) {
		const rCache = cacheDoc._selectorResultCache;
		if (rCache !== null) {
			const entries = rCache.get(root);
			if (entries !== undefined) {
				const hit = entries.get(sel);
				if (
					hit !== undefined &&
					hit.tagVer === cacheDoc._tagCacheVersion &&
					hit.detVer === cacheDetVer &&
					((hit.depMask & 1) === 0 ||
						hit.classVer === cacheDoc._classCacheVersion) &&
					((hit.depMask & 2) === 0 ||
						hit.idVer === cacheDoc._fragmentIdCacheVer) &&
					((hit.depMask & 4) === 0 ||
						hit.attrVer === cacheDoc._attrQueryVersion)
				) {
					return hit.result.slice();
				}
			}
		}
	}
	const parsed = parseSelectorList(sel);
	const kids = root._childNodes;
	if (kids.length === 0) return [];
	const scopeRoot: SelectorElement | null =
		root instanceof VirtualElement
			? root
			: root instanceof VirtualDocument
				? root.documentElement
				: null;
	if (parsed.length === 1) {
		if (parsed[0].compounds.length === 1) {
			const subj = parsed[0].compounds[0];
			if (
				subj.tag === null &&
				subj.ids.length === 0 &&
				subj.attrs.length === 0 &&
				subj.pseudos.length === 0 &&
				subj.classes.length > 0
			) {
				const out = getElementsByClassNameIn(
					root,
					subj.classes.length === 1 ? subj.classes[0] : joinSpace(subj.classes),
				);
				if (cacheDoc !== null && subj.classes.length > 1) {
					storeCombinatorSelectorCache(
						cacheDoc,
						root,
						sel,
						parsed,
						out,
						cacheDetVer,
					);
				}
				return out;
			}
			if (
				subj.tag === null &&
				subj.ids.length === 0 &&
				subj.attrs.length === 0 &&
				subj.classes.length === 0 &&
				subj.pseudos.length === 1
			) {
				const pseudo = subj.pseudos[0];
				if (pseudo.kind === 'is' || pseudo.kind === 'where') {
					const union = collectSimpleIsWhereUnion(root, pseudo.selectors);
					if (union !== null) {
						if (cacheDoc !== null) {
							storeCombinatorSelectorCache(
								cacheDoc,
								root,
								sel,
								parsed,
								union,
								cacheDetVer,
							);
						}
						return union;
					}
				}
			}
		}
		const doc =
			root instanceof VirtualDocument
				? root
				: root instanceof VirtualElement && root._isInLightDocument()
					? root.ownerDocument
					: null;
		if (
			doc === null &&
			root instanceof VirtualElement &&
			parsed[0].compounds.length === 1
		) {
			const subject = parsed[0].compounds[0];
			const list = getDetachedAttrMatches(root, subject);
			if (list !== null) {
				const tag = subject.tag;
				if (tag === null) return list.slice();
				if (list.length === 0) return [];
				const out: VirtualElement[] = [];
				for (let i = 0; i < list.length; i++) {
					if (list[i].localName === tag) out.push(list[i]);
				}
				return out;
			}
		}
		if (doc !== null) {
			const subject = parsed[0].compounds[0];
			if (
				parsed[0].compounds.length === 1 &&
				subject.ids.length === 0 &&
				subject.classes.length === 0 &&
				subject.pseudos.length === 0 &&
				subject.attrs.length === 1
			) {
				const attr = subject.attrs[0];
				if (
					!attr.caseInsensitive &&
					(attr.rawName === undefined || attr.rawName === attr.name) &&
					attr.name !== 'style' &&
					(attr.operator === null ||
						(attr.operator === '=' && attr.value !== null))
				) {
					const attrKey =
						attr.operator === null ? attr.name : attr.name + '\0' + attr.value!;
					const tag = subject.tag;
					const cached = doc._attrQueryCache.get(attrKey);
					if (cached !== undefined) {
						if (root instanceof VirtualDocument) {
							if (tag === null) return cached.slice();
							if (cached.length === 0) return [];
							const out: VirtualElement[] = [];
							for (let i = 0; i < cached.length; i++) {
								if (cached[i].localName === tag) out.push(cached[i]);
							}
							return out;
						}
						if (cached.length === 0) return [];
						const out: VirtualElement[] = [];
						for (let i = 0; i < cached.length; i++) {
							const el = cached[i];
							if (
								(tag === null || el.localName === tag) &&
								isStrictDescendant(root, el)
							)
								out.push(el);
						}
						return out;
					}
					if (doc._attrQueryCache.size < 256) {
						const isDocRoot = root instanceof VirtualDocument;
						const docKids = doc._childNodes;
						const out: VirtualElement[] = [];
						const useScratch = !queryScratchInUse;
						const stack = useScratch ? queryScratchStack : [];
						if (useScratch) queryScratchInUse = true;
						const attrName = attr.name;
						const attrVal = attr.operator === '=' ? attr.value : null;
						try {
							for (let i = docKids.length - 1; i >= 0; i--) {
								const c = docKids[i];
								if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
									stack.push(c as VirtualElement);
							}
							while (stack.length > 0) {
								const el = stack.pop()!;
								const rawAttrs = (
									el as unknown as { attrs: Map<string, string> | null }
								).attrs;
								if (rawAttrs !== null) {
									const cur = rawAttrs.get(attrName);
									if (
										cur !== undefined &&
										(attrVal === null || cur === attrVal)
									) {
										out.push(el);
									}
								}
								const children = el._childNodes;
								for (let i = children.length - 1; i >= 0; i--) {
									const c = children[i];
									if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
										stack.push(c as VirtualElement);
									}
								}
							}
						} finally {
							if (useScratch) {
								stack.length = 0;
								queryScratchInUse = false;
							}
						}
						doc._attrQueryCache.set(attrKey, out);
						doc._attrQueryNames.add(attrName);
						if (isDocRoot) {
							if (tag === null) return out.slice();
							const filtered: VirtualElement[] = [];
							for (let i = 0; i < out.length; i++) {
								if (out[i].localName === tag) filtered.push(out[i]);
							}
							return filtered;
						}
						if (out.length === 0) return [];
						const scoped: VirtualElement[] = [];
						for (let i = 0; i < out.length; i++) {
							const el = out[i];
							if (
								(tag === null || el.localName === tag) &&
								isStrictDescendant(root, el)
							) {
								scoped.push(el);
							}
						}
						return scoped;
					}
				}
			}
			let candidates: readonly VirtualElement[] | null = null;
			let tagCached: readonly VirtualElement[] | undefined;
			if (subject.ids.length > 0) {
				const idList = doc._getIdMatches(subject.ids[0]);
				candidates = idList ?? [];
			} else {
				const classes = subject.classes;
				const tag = subject.tag;
				for (let i = 0; i < classes.length; i++) {
					const cached = doc._classQueryCache.get(classes[i]);
					if (cached !== undefined) {
						if (cached.length === 0) return [];
						if (candidates === null || cached.length < candidates.length) {
							candidates = cached;
							if (candidates.length === 1) break;
						}
					}
					if (tag !== null && doc._tagClassCache.size > 0) {
						const tc = doc._tagClassCache.get(`${tag}\0${classes[i]}`);
						if (tc !== undefined) {
							if (tc.length === 0) return [];
							if (candidates === null || tc.length < candidates.length) {
								candidates = tc;
								if (candidates.length === 1) break;
							}
						}
					}
				}
				if ((candidates === null || candidates.length > 1) && tag !== null) {
					tagCached = doc._tagQueryCache.get(tag);
					if (tagCached !== undefined) {
						if (tagCached.length === 0) return [];
						if (candidates === null || tagCached.length < candidates.length) {
							candidates = tagCached;
						}
					}
				}
				if (
					(candidates === null || candidates.length > 1) &&
					subject.attrs.length > 0 &&
					doc._attrQueryCache.size > 0
				) {
					const attrs = subject.attrs;
					for (let i = 0; i < attrs.length; i++) {
						const attr = attrs[i];
						if (
							!attr.caseInsensitive &&
							(attr.rawName === undefined || attr.rawName === attr.name) &&
							attr.name !== 'style' &&
							(attr.operator === null ||
								(attr.operator === '=' && attr.value !== null))
						) {
							const attrKey =
								attr.operator === null
									? attr.name
									: attr.name + '\0' + attr.value!;
							const attrCached = doc._attrQueryCache.get(attrKey);
							if (attrCached !== undefined) {
								if (attrCached.length === 0) return [];
								if (
									candidates === null ||
									attrCached.length < candidates.length
								) {
									candidates = attrCached;
									if (candidates.length === 1) break;
								}
							}
						}
					}
				}
			}
			if (candidates === null && parsed[0].compounds.length === 1) {
				if (subject.classes.length > 0 && doc._classQueryCache.size < 256) {
					candidates = getElementsByClassNameIn(doc, subject.classes[0]);
				} else if (subject.tag !== null && doc._tagQueryCache.size < 256) {
					tagCached = getElementsByTagNameIn(
						doc,
						subject.rawTag ?? subject.tag,
					);
					candidates = tagCached;
				}
			}
			if (candidates !== null) {
				if (candidates.length === 0) return [];
				const out: VirtualElement[] = [];
				const checkSubtree = root instanceof VirtualElement;
				// On a small element inside a large document, a bounded subtree walk
				// avoids scanning doc-wide candidates with root.contains(el).
				if (checkSubtree && candidates.length > 16) {
					const budget = Math.min(candidates.length, 64);
					const useScratch = !queryScratchInUse;
					const stack = useScratch ? queryScratchStack : [];
					if (useScratch) queryScratchInUse = true;
					let visited = 0;
					let exhausted = false;
					try {
						for (let i = kids.length - 1; i >= 0; i--) {
							const c = kids[i];
							if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
								stack.push(c as VirtualElement);
						}
						while (stack.length > 0) {
							if (++visited > budget) {
								exhausted = true;
								break;
							}
							const el = stack.pop()!;
							if (matchesParsedList(el, parsed, scopeRoot)) out.push(el);
							const children = el._childNodes;
							for (let i = children.length - 1; i >= 0; i--) {
								const c = children[i];
								if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
									stack.push(c as VirtualElement);
								}
							}
						}
					} finally {
						if (useScratch) {
							stack.length = 0;
							queryScratchInUse = false;
						}
					}
					if (!exhausted) return out;
					out.length = 0;
				}
				let seedTagClasses:
					{ name: string; key: string; list: VirtualElement[] }[] | null = null;
				if (
					tagCached !== undefined &&
					candidates === tagCached &&
					tagCached.length > 64 &&
					subject.tag !== null &&
					subject.classes.length > 0 &&
					doc._tagClassCache.size < 256
				) {
					const cls = subject.classes;
					const tag = subject.tag;
					for (let i = 0; i < cls.length; i++) {
						const name = cls[i];
						const key = `${tag}\0${name}`;
						if (cls.indexOf(name) === i && !doc._tagClassCache.has(key)) {
							(seedTagClasses ??= []).push({ name, key, list: [] });
						}
					}
				}
				for (let i = 0; i < candidates.length; i++) {
					const el = candidates[i];
					if (seedTagClasses !== null) {
						for (let s = 0; s < seedTagClasses.length; s++) {
							if (el.hasClass(seedTagClasses[s].name)) {
								seedTagClasses[s].list.push(el);
							}
						}
					}
					if (
						(!checkSubtree || isStrictDescendant(root, el)) &&
						matchesParsedList(el, parsed, scopeRoot)
					) {
						out.push(el);
					}
				}
				if (seedTagClasses !== null) {
					for (let s = 0; s < seedTagClasses.length; s++) {
						if (doc._tagClassCache.size < 256) {
							doc._tagClassCache.set(
								seedTagClasses[s].key,
								seedTagClasses[s].list,
							);
						}
					}
				}
				if (cacheDoc !== null) {
					storeCombinatorSelectorCache(
						cacheDoc,
						root,
						sel,
						parsed,
						out,
						cacheDetVer,
					);
				}
				return out;
			}
		}
	}
	let seedTag: string | null = null;
	let seedTagBucket: VirtualElement[] | null = null;
	let seedClasses: string[] | null = null;
	let seedClassBuckets: VirtualElement[][] | null = null;
	if (root instanceof VirtualDocument && parsed.length === 1) {
		const subject = parsed[0].compounds[0];
		if (
			subject.tag !== null &&
			subject.tag !== '*' &&
			subject.tag === subject.tag.toLowerCase() &&
			root._tagQueryCache.size < 256 &&
			!root._tagQueryCache.has(subject.tag)
		) {
			seedTag = subject.tag;
			seedTagBucket = [];
		}
		if (subject.classes.length > 0 && root._classQueryCache.size < 256) {
			const room = 256 - root._classQueryCache.size;
			const names: string[] = [];
			const buckets: VirtualElement[][] = [];
			for (let i = 0; i < subject.classes.length && names.length < room; i++) {
				const cls = subject.classes[i];
				if (!names.includes(cls) && !root._classQueryCache.has(cls)) {
					names.push(cls);
					buckets.push([]);
				}
			}
			if (names.length > 0) {
				seedClasses = names;
				seedClassBuckets = buckets;
			}
		}
	}
	const out: VirtualElement[] = [];
	const useScratch = !queryScratchInUse;
	const stack = useScratch ? queryScratchStack : [];
	if (useScratch) queryScratchInUse = true;
	try {
		for (let i = kids.length - 1; i >= 0; i--) {
			const c = kids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE)
				stack.push(c as VirtualElement);
		}
		while (stack.length > 0) {
			const el = stack.pop()!;
			if (seedTagBucket !== null && el.localName === seedTag) {
				seedTagBucket.push(el);
			}
			if (seedClasses !== null && seedClassBuckets !== null) {
				for (let i = 0; i < seedClasses.length; i++) {
					if (el.hasClass(seedClasses[i])) seedClassBuckets[i].push(el);
				}
			}
			if (matchesParsedList(el, parsed, scopeRoot)) out.push(el);
			const children = el._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
					stack.push(c as VirtualElement);
				}
			}
		}
		if (root instanceof VirtualDocument) {
			if (
				seedTag !== null &&
				seedTagBucket !== null &&
				root._tagQueryCache.size < 256
			) {
				root._tagQueryCache.set(seedTag, seedTagBucket);
			}
			if (seedClasses !== null && seedClassBuckets !== null) {
				for (let i = 0; i < seedClasses.length; i++) {
					if (root._classQueryCache.size >= 256) break;
					root._classQueryCache.set(seedClasses[i], seedClassBuckets[i]);
				}
			}
		}
		if (cacheDoc !== null) {
			storeCombinatorSelectorCache(
				cacheDoc,
				root,
				sel,
				parsed,
				out,
				cacheDetVer,
			);
		}
		return out;
	} finally {
		if (useScratch) {
			stack.length = 0;
			queryScratchInUse = false;
		}
	}
}

function createLiveElementsCollection(
	root: VirtualNode,
	collect: () => VirtualElement[],
	versionOf: (doc: VirtualDocument) => number = (d) => d._layoutMutationVersion,
): VirtualElement[] {
	const doc =
		root.nodeType === NODE_TYPE.DOCUMENT_NODE
			? (root as VirtualDocument)
			: root._ownerDocument;
	let cachedVersion = -1;
	let cachedList: VirtualElement[] = [];
	const sync = (): VirtualElement[] => {
		if (doc !== null) {
			const ver = versionOf(doc);
			if (ver === cachedVersion) return cachedList;
			cachedList = collect();
			cachedVersion = ver;
			return cachedList;
		}
		cachedList = collect();
		return cachedList;
	};
	return new Proxy([] as VirtualElement[], {
		get(_target, prop, receiver) {
			const list =
				doc !== null && versionOf(doc) === cachedVersion ? cachedList : sync();
			if (prop === 'length') return list.length;
			if (typeof prop === 'string') {
				const c0 = prop.charCodeAt(0);
				if (c0 >= 48 && c0 <= 57) {
					const idx = +prop;
					if (idx >= 0 && idx < list.length && (idx | 0) === idx) {
						return list[idx];
					}
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return list[idx];
					}
				}
				if (prop === 'item') {
					return (index: number): VirtualElement | null => {
						const cur = sync();
						const i = Math.trunc(Number(index));
						return i >= 0 && i < cur.length ? cur[i] : null;
					};
				}
				if (prop === 'namedItem') {
					return (name: string): VirtualElement | null => {
						const cur = sync();
						for (let i = 0; i < cur.length; i++) {
							if (cur[i].id === name) return cur[i];
						}
						for (let i = 0; i < cur.length; i++) {
							if (cur[i].getAttribute('name') === name) return cur[i];
						}
						return null;
					};
				}
			} else if (prop === Symbol.iterator) {
				return () => list[Symbol.iterator]();
			}
			const val = Reflect.get(list, prop, list);
			return typeof val === 'function'
				? val.bind(list)
				: (val ?? Reflect.get(_target, prop, receiver));
		},
		has(_target, prop) {
			return Reflect.has(sync(), prop);
		},
		ownKeys() {
			return Reflect.ownKeys(sync());
		},
		getOwnPropertyDescriptor(_target, prop) {
			const desc = Reflect.getOwnPropertyDescriptor(sync(), prop);
			if (desc && prop !== 'length') {
				return { ...desc, configurable: true };
			}
			return desc;
		},
	});
}

const elementWildcardCache = new WeakMap<
	VirtualNode,
	{ ver: number; list: VirtualElement[] }
>();

function isStrictDescendant(root: VirtualNode, el: VirtualNode): boolean {
	let cur = el._parentNode;
	while (cur !== null) {
		if (cur === root) return true;
		cur = cur._parentNode;
	}
	return false;
}

function getElementDocCachedMatches(
	root: VirtualNode,
	kind: 2 | 3,
	val: string,
): VirtualElement[] | null {
	const doc = root._ownerDocument;
	if (!doc || !root._isInLightDocument()) return null;
	const cache = kind === 2 ? doc._classQueryCache : doc._tagQueryCache;
	let list = cache.get(val);
	if (list === undefined) {
		list =
			kind === 2
				? getElementsByClassNameIn(doc, val, true)
				: getElementsByTagNameIn(doc, val, true);
	}
	if (list.length === 0) return [];
	if (
		list.length > 512 &&
		root._parentNode !== doc &&
		!(
			root.nodeType === NODE_TYPE.ELEMENT_NODE &&
			(root as VirtualElement).localName === 'body' &&
			root._parentNode?._parentNode === doc
		)
	) {
		return null;
	}
	const out: VirtualElement[] = [];
	const directDocChild = root._parentNode === doc;
	for (let i = 0; i < list.length; i++) {
		const el = list[i];
		if (directDocChild ? el !== root : isStrictDescendant(root, el)) {
			out.push(el);
		}
	}
	return out;
}

function getElementDocCachedFirst(
	root: VirtualNode,
	kind: 2 | 3,
	val: string,
): VirtualElement | null | undefined {
	const doc = root._ownerDocument;
	if (!doc || !root._isInLightDocument()) return undefined;
	const cache = kind === 2 ? doc._classQueryCache : doc._tagQueryCache;
	let list = cache.get(val);
	if (list === undefined) {
		list =
			kind === 2
				? getElementsByClassNameIn(doc, val, true)
				: getElementsByTagNameIn(doc, val, true);
	}
	if (list.length === 0) return null;
	if (
		list.length > 512 &&
		root._parentNode !== doc &&
		!(
			root.nodeType === NODE_TYPE.ELEMENT_NODE &&
			(root as VirtualElement).localName === 'body' &&
			root._parentNode?._parentNode === doc
		)
	) {
		return undefined;
	}
	const directDocChild = root._parentNode === doc;
	for (let i = 0; i < list.length; i++) {
		const el = list[i];
		if (directDocChild ? el !== root : isStrictDescendant(root, el)) return el;
	}
	return null;
}

const elementClassCache = new WeakMap<
	VirtualNode,
	{ ver: number; map: Map<string, VirtualElement[]> }
>();

const ASCII_WS_SPLIT_RE = /[\t\n\f\r ]+/;

function isAsciiWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}

function getElementsByClassNameIn(
	root: VirtualNode,
	classNames: string,
	noCopy = false,
): VirtualElement[] {
	const isDoc = root.nodeType === NODE_TYPE.DOCUMENT_NODE;
	if (isDoc) {
		const rawCached = (root as VirtualDocument)._classQueryCache.get(
			classNames,
		);
		if (rawCached !== undefined) return noCopy ? rawCached : rawCached.slice();
	}
	let lo = 0;
	let hi = classNames.length;
	while (lo < hi && isAsciiWs(classNames.charCodeAt(lo))) lo++;
	while (hi > lo && isAsciiWs(classNames.charCodeAt(hi - 1))) hi--;
	if (lo === hi) return [];
	const trimmed =
		lo === 0 && hi === classNames.length
			? classNames
			: classNames.slice(lo, hi);
	let hasWs = false;
	for (let i = 0; i < trimmed.length; i++) {
		if (isAsciiWs(trimmed.charCodeAt(i))) {
			hasWs = true;
			break;
		}
	}
	const required = hasWs ? trimmed.split(ASCII_WS_SPLIT_RE) : null;
	const cacheKey = required ? joinSpace(required) : trimmed;
	let elementClassDoc: VirtualDocument | null = null;
	if (isDoc) {
		if (cacheKey !== classNames) {
			const cached = (root as VirtualDocument)._classQueryCache.get(cacheKey);
			if (cached !== undefined) return noCopy ? cached : cached.slice();
		}
		if (
			required !== null &&
			(root as VirtualDocument)._classQueryCache.size > 0
		) {
			const cache = (root as VirtualDocument)._classQueryCache;
			let bestList: VirtualElement[] | null = null;
			let bestIdx = -1;
			for (let i = 0; i < required.length; i++) {
				const list = cache.get(required[i]);
				if (list !== undefined) {
					if (list.length === 0) {
						if (cache.size < 256) cache.set(cacheKey, []);
						return [];
					}
					if (bestList === null || list.length < bestList.length) {
						bestList = list;
						bestIdx = i;
					}
				}
			}
			if (bestList !== null) {
				const out: VirtualElement[] = [];
				const reqLen = required.length;
				for (let i = 0; i < bestList.length; i++) {
					const el = bestList[i];
					let ok = true;
					for (let j = 0; j < reqLen; j++) {
						if (j !== bestIdx && !el.hasClass(required[j])) {
							ok = false;
							break;
						}
					}
					if (ok) out.push(el);
				}
				if (cache.size < 256) {
					cache.set(cacheKey, out);
					return noCopy ? out : out.slice();
				}
				return out;
			}
		}
	} else {
		if (root._childNodes.length === 0) return [];
		const doc = root._ownerDocument;
		let classCacheVer = -1;
		if (doc) {
			elementClassDoc = doc;
			classCacheVer = root._isInLightDocument()
				? doc._classCacheVersion
				: doc._classCacheVersion +
					doc._detachedClassVersion +
					doc._detachedChildVersion +
					1000000007;
			const entry = elementClassCache.get(root);
			if (entry && entry.ver === classCacheVer) {
				const hit = entry.map.get(cacheKey);
				if (hit !== undefined) return hit.slice();
			}
		}
		const found = getElementDocCachedMatches(root, 2, cacheKey);
		if (found !== null) {
			if (elementClassDoc !== null) {
				let entry = elementClassCache.get(root);
				if (!entry || entry.ver !== classCacheVer) {
					entry = { ver: classCacheVer, map: new Map() };
					elementClassCache.set(root, entry);
				}
				if (entry.map.size < 32) entry.map.set(cacheKey, found.slice());
			}
			return found;
		}
		if (required !== null) {
			const doc = root.ownerDocument;
			if (doc && doc._classQueryCache.size > 0 && root._isInLightDocument()) {
				const cache = doc._classQueryCache;
				let bestList: VirtualElement[] | null = null;
				let bestIdx = -1;
				for (let i = 0; i < required.length; i++) {
					const list = cache.get(required[i]);
					if (list !== undefined) {
						if (list.length === 0) return [];
						if (bestList === null || list.length < bestList.length) {
							bestList = list;
							bestIdx = i;
						}
					}
				}
				if (
					bestList !== null &&
					(bestList.length <= 512 ||
						root._parentNode === doc ||
						(root instanceof VirtualElement &&
							root.localName === 'body' &&
							root._parentNode?._parentNode === doc))
				) {
					const out: VirtualElement[] = [];
					const reqLen = required.length;
					for (let i = 0; i < bestList.length; i++) {
						const el = bestList[i];
						if (el === root || !root.contains(el)) continue;
						let ok = true;
						for (let j = 0; j < reqLen; j++) {
							if (j !== bestIdx && !el.hasClass(required[j])) {
								ok = false;
								break;
							}
						}
						if (ok) out.push(el);
					}
					return out;
				}
			}
		}
	}
	const out: VirtualElement[] = [];
	const useScratch = !queryScratchInUse;
	const stack = useScratch ? queryScratchStack : [];
	if (useScratch) queryScratchInUse = true;
	try {
		const kids = root._childNodes;
		for (let i = kids.length - 1; i >= 0; i--) {
			const c = kids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
				stack.push(c as VirtualElement);
			}
		}
		if (required === null) {
			while (stack.length > 0) {
				const el = stack.pop()!;
				if (el.hasClass(trimmed)) out.push(el);
				const children = el._childNodes;
				for (let i = children.length - 1; i >= 0; i--) {
					const c = children[i];
					if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
						stack.push(c as VirtualElement);
					}
				}
			}
		} else {
			const reqLen = required.length;
			while (stack.length > 0) {
				const el = stack.pop()!;
				let ok = true;
				for (let i = 0; i < reqLen; i++) {
					if (!el.hasClass(required[i])) {
						ok = false;
						break;
					}
				}
				if (ok) out.push(el);
				const children = el._childNodes;
				for (let i = children.length - 1; i >= 0; i--) {
					const c = children[i];
					if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
						stack.push(c as VirtualElement);
					}
				}
			}
		}
	} finally {
		if (useScratch) {
			stack.length = 0;
			queryScratchInUse = false;
		}
	}
	if (isDoc) {
		const doc = root as VirtualDocument;
		if (doc._classQueryCache.size < 256) {
			doc._classQueryCache.set(cacheKey, out);
			return noCopy ? out : out.slice();
		}
	} else if (elementClassDoc !== null) {
		const ver = root._isInLightDocument()
			? elementClassDoc._classCacheVersion
			: elementClassDoc._classCacheVersion +
				elementClassDoc._detachedClassVersion +
				elementClassDoc._detachedChildVersion +
				1000000007;
		let entry = elementClassCache.get(root);
		if (!entry || entry.ver !== ver) {
			entry = { ver, map: new Map() };
			elementClassCache.set(root, entry);
		}
		if (entry.map.size < 32) {
			entry.map.set(cacheKey, out);
			return out.slice();
		}
	}
	return out;
}

const elementTagCache = new WeakMap<
	VirtualNode,
	{ ver: number; map: Map<string, VirtualElement[]> }
>();

function getElementsByTagNameNSIn(
	root: VirtualNode,
	namespaceURI: string | null,
	localName: string,
): VirtualElement[] {
	const ns = namespaceURI === '' || namespaceURI === null ? null : namespaceURI;
	const matchAnyNs = ns === '*';
	const matchAnyName = localName === '*';
	const results: VirtualElement[] = [];
	const children = root._childNodes;
	if (children.length === 0) return results;
	const stack: VirtualNode[] = [];
	for (let i = children.length - 1; i >= 0; i--) {
		const ch = children[i];
		if (ch.nodeType === NODE_TYPE.ELEMENT_NODE) stack.push(ch);
	}
	while (stack.length > 0) {
		const el = stack.pop() as VirtualElement;
		const elNs = el.namespaceURI ?? null;
		if (
			(matchAnyNs || elNs === ns) &&
			(matchAnyName || el.localName === localName)
		) {
			results.push(el);
		}
		const sub = el._childNodes;
		for (let i = sub.length - 1; i >= 0; i--) {
			const ch = sub[i];
			if (ch.nodeType === NODE_TYPE.ELEMENT_NODE) stack.push(ch);
		}
	}
	return results;
}

function getElementsByTagNameIn(
	root: VirtualNode,
	tagName: string,
	noCopy = false,
): VirtualElement[] {
	const isDoc = root.nodeType === NODE_TYPE.DOCUMENT_NODE;
	const isXmlDoc =
		(isDoc ? (root as VirtualDocument) : root._ownerDocument)?._isXML === true;
	const rawTag = tagName;
	if (isDoc) {
		const rawCached = (root as VirtualDocument)._tagQueryCache.get(rawTag);
		if (rawCached !== undefined) return rawCached.slice();
	}
	const htmlWanted = isXmlDoc ? rawTag : asciiLower(rawTag);
	const wildcard = rawTag === '*';
	let wildcardDoc: VirtualDocument | null = null;
	let wildcardVer = -1;
	let elementTagDoc: VirtualDocument | null = null;
	let elementTagVer = -1;
	if (!isDoc) {
		if (root._childNodes.length === 0) return [];
		const doc = root._ownerDocument;
		if (wildcard) {
			if (doc) {
				wildcardDoc = doc;
				wildcardVer = root._isInLightDocument()
					? doc._tagCacheVersion
					: doc._tagCacheVersion + doc._detachedChildVersion + 1000000007;
				const cached = elementWildcardCache.get(root);
				if (cached && cached.ver === wildcardVer) {
					return cached.list.slice();
				}
			}
		} else {
			if (doc) {
				elementTagDoc = doc;
				elementTagVer = root._isInLightDocument()
					? doc._tagCacheVersion
					: doc._tagCacheVersion + doc._detachedChildVersion + 1000000007;
				const entry = elementTagCache.get(root);
				if (entry && entry.ver === elementTagVer) {
					const hit = entry.map.get(rawTag);
					if (hit !== undefined) return hit.slice();
				}
			}
			const found = getElementDocCachedMatches(root, 3, rawTag);
			if (found !== null) {
				if (elementTagDoc !== null) {
					let entry = elementTagCache.get(root);
					if (!entry || entry.ver !== elementTagVer) {
						entry = { ver: elementTagVer, map: new Map() };
						elementTagCache.set(root, entry);
					}
					if (entry.map.size < 32) entry.map.set(rawTag, found.slice());
				}
				return found;
			}
		}
	}
	const out: VirtualElement[] = [];
	const useScratch = !queryScratchInUse;
	const stack = useScratch ? queryScratchStack : [];
	if (useScratch) queryScratchInUse = true;
	try {
		const kids = root._childNodes;
		for (let i = kids.length - 1; i >= 0; i--) {
			const c = kids[i];
			if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
				stack.push(c as VirtualElement);
			}
		}
		while (stack.length > 0) {
			const el = stack.pop()!;
			if (
				wildcard ||
				(!isXmlDoc && el.namespaceURI === 'http://www.w3.org/1999/xhtml'
					? el.localName === htmlWanted ||
						equalsAsciiLower(el.localName, htmlWanted)
					: el.localName === rawTag)
			)
				out.push(el);
			const children = el._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i];
				if (c.nodeType === NODE_TYPE.ELEMENT_NODE) {
					stack.push(c as VirtualElement);
				}
			}
		}
	} finally {
		if (useScratch) {
			stack.length = 0;
			queryScratchInUse = false;
		}
	}
	if (isDoc) {
		const doc = root as VirtualDocument;
		if (doc._tagQueryCache.size < 256) {
			doc._tagQueryCache.set(rawTag, out);
			return noCopy ? out : out.slice();
		}
	} else if (wildcardDoc !== null) {
		elementWildcardCache.set(root, {
			ver: wildcardVer,
			list: out,
		});
		return out.slice();
	} else if (elementTagDoc !== null) {
		let entry = elementTagCache.get(root);
		if (!entry || entry.ver !== elementTagVer) {
			entry = { ver: elementTagVer, map: new Map() };
			elementTagCache.set(root, entry);
		}
		if (entry.map.size < 32) {
			entry.map.set(rawTag, out);
			return out.slice();
		}
	}
	return out;
}

// --- HTML parser & serializer ---

function isVoidElement(tag: string): boolean {
	switch (tag) {
		case 'area':
		case 'base':
		case 'br':
		case 'col':
		case 'embed':
		case 'hr':
		case 'img':
		case 'input':
		case 'link':
		case 'meta':
		case 'param':
		case 'source':
		case 'track':
		case 'wbr':
			return true;
		default:
			return false;
	}
}

function isRawTextElement(tag: string): boolean {
	return (
		tag === 'script' ||
		tag === 'style' ||
		tag === 'textarea' ||
		tag === 'title' ||
		tag === 'iframe' ||
		tag === 'noscript' ||
		tag === 'noembed' ||
		tag === 'noframes' ||
		tag === 'xmp'
	);
}
function isRawtextInnerHtmlTag(tag: string): boolean {
	return (
		tag === 'SCRIPT' ||
		tag === 'STYLE' ||
		tag === 'TEXTAREA' ||
		tag === 'TITLE' ||
		tag === 'IFRAME' ||
		tag === 'XMP' ||
		tag === 'NOEMBED' ||
		tag === 'NOFRAMES' ||
		tag === 'PLAINTEXT'
	);
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
	mdash: '\u2014',
	ndash: '\u2013',
	hellip: '\u2026',
	lsquo: '\u2018',
	rsquo: '\u2019',
	ldquo: '\u201c',
	rdquo: '\u201d',
	sbquo: '\u201a',
	bdquo: '\u201e',
	lsaquo: '\u2039',
	rsaquo: '\u203a',
	laquo: '\u00ab',
	raquo: '\u00bb',
	bull: '\u2022',
	middot: '\u00b7',
	copy: '\u00a9',
	reg: '\u00ae',
	trade: '\u2122',
	times: '\u00d7',
	divide: '\u00f7',
	plusmn: '\u00b1',
	minus: '\u2212',
	ne: '\u2260',
	le: '\u2264',
	ge: '\u2265',
	approx: '\u2248',
	equiv: '\u2261',
	infin: '\u221e',
	deg: '\u00b0',
	prime: '\u2032',
	Prime: '\u2033',
	sect: '\u00a7',
	para: '\u00b6',
	dagger: '\u2020',
	Dagger: '\u2021',
	permil: '\u2030',
	euro: '\u20ac',
	pound: '\u00a3',
	yen: '\u00a5',
	cent: '\u00a2',
	curren: '\u00a4',
	frac14: '\u00bc',
	frac12: '\u00bd',
	frac34: '\u00be',
	sup1: '\u00b9',
	sup2: '\u00b2',
	sup3: '\u00b3',
	iexcl: '\u00a1',
	iquest: '\u00bf',
	micro: '\u00b5',
	not: '\u00ac',
	shy: '\u00ad',
	macr: '\u00af',
	acute: '\u00b4',
	cedil: '\u00b8',
	ordf: '\u00aa',
	ordm: '\u00ba',
	ensp: '\u2002',
	emsp: '\u2003',
	thinsp: '\u2009',
	zwnj: '\u200c',
	zwj: '\u200d',
	lrm: '\u200e',
	rlm: '\u200f',
	larr: '\u2190',
	uarr: '\u2191',
	rarr: '\u2192',
	darr: '\u2193',
	harr: '\u2194',
	lArr: '\u21d0',
	uArr: '\u21d1',
	rArr: '\u21d2',
	dArr: '\u21d3',
	hArr: '\u21d4',
	spades: '\u2660',
	clubs: '\u2663',
	hearts: '\u2665',
	diams: '\u2666',
	star: '\u2605',
	check: '\u2713',
	cross: '\u2717',
	alpha: '\u03b1',
	beta: '\u03b2',
	gamma: '\u03b3',
	delta: '\u03b4',
	epsilon: '\u03b5',
	lambda: '\u03bb',
	mu: '\u03bc',
	pi: '\u03c0',
	sigma: '\u03c3',
	omega: '\u03c9',
	Delta: '\u0394',
	Omega: '\u03a9',
	sum: '\u2211',
	prod: '\u220f',
	radic: '\u221a',
	int: '\u222b',
	part: '\u2202',
	nabla: '\u2207',
	empty: '\u2205',
	isin: '\u2208',
	notin: '\u2209',
	sub: '\u2282',
	sup: '\u2283',
	and: '\u2227',
	or: '\u2228',
	cap: '\u2229',
	cup: '\u222a',
	forall: '\u2200',
	exist: '\u2203',
	oline: '\u203e',
	frasl: '\u2044',
	loz: '\u25ca',
	Agrave: '\u00c0',
	Aacute: '\u00c1',
	Acirc: '\u00c2',
	Atilde: '\u00c3',
	Auml: '\u00c4',
	Aring: '\u00c5',
	AElig: '\u00c6',
	Ccedil: '\u00c7',
	Egrave: '\u00c8',
	Eacute: '\u00c9',
	Ecirc: '\u00ca',
	Euml: '\u00cb',
	Igrave: '\u00cc',
	Iacute: '\u00cd',
	Icirc: '\u00ce',
	Iuml: '\u00cf',
	Ntilde: '\u00d1',
	Ograve: '\u00d2',
	Oacute: '\u00d3',
	Ocirc: '\u00d4',
	Otilde: '\u00d5',
	Ouml: '\u00d6',
	Oslash: '\u00d8',
	Ugrave: '\u00d9',
	Uacute: '\u00da',
	Ucirc: '\u00db',
	Uuml: '\u00dc',
	Yacute: '\u00dd',
	szlig: '\u00df',
	agrave: '\u00e0',
	aacute: '\u00e1',
	acirc: '\u00e2',
	atilde: '\u00e3',
	auml: '\u00e4',
	aring: '\u00e5',
	aelig: '\u00e6',
	ccedil: '\u00e7',
	egrave: '\u00e8',
	eacute: '\u00e9',
	ecirc: '\u00ea',
	euml: '\u00eb',
	igrave: '\u00ec',
	iacute: '\u00ed',
	icirc: '\u00ee',
	iuml: '\u00ef',
	ntilde: '\u00f1',
	ograve: '\u00f2',
	oacute: '\u00f3',
	ocirc: '\u00f4',
	otilde: '\u00f5',
	ouml: '\u00f6',
	oslash: '\u00f8',
	ugrave: '\u00f9',
	uacute: '\u00fa',
	ucirc: '\u00fb',
	uuml: '\u00fc',
	yacute: '\u00fd',
	yuml: '\u00ff',
	oelig: '\u0153',
	OElig: '\u0152',
};
Object.setPrototypeOf(NAMED_ENTITIES, null);

// WHATWG HTML 13.2.5.73 numeric character reference remap for 0x80..0x9F.
const WIN1252_C1_REMAP = [
	0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
	0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f, 0x0090, 0x2018,
	0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161,
	0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];

function decodeCodePoint(cp: number): string {
	if (!Number.isFinite(cp)) return '';
	if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
		return '\uFFFD';
	}
	if (cp >= 0x80 && cp <= 0x9f) {
		return String.fromCharCode(WIN1252_C1_REMAP[cp - 0x80]);
	}
	return String.fromCodePoint(cp);
}

// Legacy HTML5 named character references allowed without a trailing ';'
// (WHATWG §13.2.5.73). In attribute values they are only decoded when not
// followed by '=' or an ASCII alphanumeric character.
const LEGACY_NAMED_ENTITIES: ReadonlySet<string> = new Set([
	'AElig',
	'AMP',
	'Aacute',
	'Acirc',
	'Agrave',
	'Aring',
	'Atilde',
	'Auml',
	'COPY',
	'Ccedil',
	'ETH',
	'Eacute',
	'Ecirc',
	'Egrave',
	'Euml',
	'GT',
	'Iacute',
	'Icirc',
	'Igrave',
	'Iuml',
	'LT',
	'Ntilde',
	'Oacute',
	'Ocirc',
	'Ograve',
	'Oslash',
	'Otilde',
	'Ouml',
	'QUOT',
	'REG',
	'THORN',
	'Uacute',
	'Ucirc',
	'Ugrave',
	'Uuml',
	'Yacute',
	'aacute',
	'acirc',
	'acute',
	'aelig',
	'agrave',
	'amp',
	'aring',
	'atilde',
	'auml',
	'brvbar',
	'ccedil',
	'cedil',
	'cent',
	'copy',
	'curren',
	'deg',
	'divide',
	'eacute',
	'ecirc',
	'egrave',
	'eth',
	'euml',
	'frac12',
	'frac14',
	'frac34',
	'gt',
	'iacute',
	'icirc',
	'iexcl',
	'igrave',
	'iquest',
	'iuml',
	'laquo',
	'lt',
	'macr',
	'micro',
	'middot',
	'nbsp',
	'not',
	'ntilde',
	'oacute',
	'ocirc',
	'ograve',
	'ordf',
	'ordm',
	'oslash',
	'otilde',
	'ouml',
	'para',
	'plusmn',
	'pound',
	'quot',
	'raquo',
	'reg',
	'sect',
	'shy',
	'sup1',
	'sup2',
	'sup3',
	'szlig',
	'thorn',
	'times',
	'uacute',
	'ucirc',
	'ugrave',
	'uml',
	'uuml',
	'yacute',
	'yen',
	'yuml',
]);

/**
 * Single-pass O(N) HTML entity decoder. Avoids `String.prototype.replace`
 * with a global regex + callback (quadratic bump-heap concat in js2wasm)
 * and avoids backward `slice()` indices into `text` (which reset js2wasm's
 * forward-only UTF-8 cursor to byte 0 on non-ASCII attributes).
 */
function decodeEntities(text: string, isAttr = false): string {
	let ampIdx = text.indexOf('&');
	if (ampIdx < 0) return text;
	const len = text.length;
	let out = '';
	let lastCopy = 0;

	while (ampIdx >= 0) {
		const start = ampIdx + 1;
		const nextAmp = text.indexOf('&', start);
		const segEnd = nextAmp >= 0 ? nextAmp : len;
		let consumeEnd = 0;
		let decoded: string | null = null;

		if (segEnd - start >= 2) {
			const c0 = text.charCodeAt(start);
			if (c0 === 35 /* # */) {
				const c1 = text.charCodeAt(start + 1);
				if (c1 === 120 /* x */ || c1 === 88 /* X */) {
					let cp = 0;
					let i = start + 2;
					while (i < segEnd) {
						const ch = text.charCodeAt(i);
						if (ch === 59 /* ; */) break;
						let d: number;
						if (ch >= 48 && ch <= 57) d = ch - 48;
						else if (ch >= 65 && ch <= 70) d = ch - 55;
						else if (ch >= 97 && ch <= 102) d = ch - 87;
						else break;
						if (cp <= 0x10ffff) cp = cp * 16 + d;
						i++;
					}
					if (i > start + 2 && i < segEnd && text.charCodeAt(i) === 59) {
						const s = decodeCodePoint(cp);
						if (s) {
							decoded = s;
							consumeEnd = i + 1;
						}
					}
				} else {
					let cp = 0;
					let i = start + 1;
					while (i < segEnd) {
						const ch = text.charCodeAt(i);
						if (ch === 59 /* ; */) break;
						if (ch < 48 || ch > 57) break;
						if (cp <= 0x10ffff) cp = cp * 10 + (ch - 48);
						i++;
					}
					if (i > start + 1 && i < segEnd && text.charCodeAt(i) === 59) {
						const s = decodeCodePoint(cp);
						if (s) {
							decoded = s;
							consumeEnd = i + 1;
						}
					}
				}
			} else if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
				let i = start + 1;
				while (i < segEnd) {
					const ch = text.charCodeAt(i);
					if (ch === 59 /* ; */) break;
					if (!(
						(ch >= 48 && ch <= 57) ||
						(ch >= 65 && ch <= 90) ||
						(ch >= 97 && ch <= 122)
					)) {
						break;
					}
					i++;
				}
				const named = text.slice(start, i);
				if (i < segEnd && text.charCodeAt(i) === 59) {
					const val = NAMED_ENTITIES[named];
					if (val !== undefined) {
						decoded = val;
						consumeEnd = i + 1;
					}
				} else if (LEGACY_NAMED_ENTITIES.has(named)) {
					const val = NAMED_ENTITIES[named];
					if (val !== undefined) {
						// In attribute values, HTML5 forbids decoding a legacy
						// semicolon-less entity followed by '=' or [0-9A-Za-z].
						const nextCh = i < segEnd ? text.charCodeAt(i) : -1;
						if (!isAttr || nextCh !== 61 /* = */) {
							decoded = val;
							consumeEnd = i;
						}
					}
				}
			}
		}

		if (decoded !== null) {
			if (ampIdx > lastCopy) out += text.slice(lastCopy, ampIdx);
			out += decoded;
			lastCopy = consumeEnd;
		}
		ampIdx = nextAmp;
	}
	if (lastCopy === 0) return text;
	return lastCopy < len ? out + text.slice(lastCopy) : out;
}

function escapeText(text: string): string {
	if (
		!text.includes('&') &&
		!text.includes('<') &&
		!text.includes('>') &&
		!text.includes('\u00a0')
	)
		return text;
	const len = text.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code > 62 && code !== 160) continue;
		let esc: string;
		if (code === 38) esc = '&amp;';
		else if (code === 60) esc = '&lt;';
		else if (code === 62) esc = '&gt;';
		else if (code === 160) esc = '&nbsp;';
		else continue;
		out += text.slice(last, i) + esc;
		last = i + 1;
	}
	return last === 0 ? text : out + text.slice(last);
}

function escapeAttr(value: string): string {
	if (
		!value.includes('&') &&
		!value.includes('"') &&
		!value.includes('<') &&
		!value.includes('>') &&
		!value.includes('\u00a0')
	) {
		return value;
	}
	const len = value.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		const code = value.charCodeAt(i);
		if (code > 62 && code !== 160) continue;
		let esc: string;
		if (code === 38) esc = '&amp;';
		else if (code === 34) esc = '&quot;';
		else if (code === 60) esc = '&lt;';
		else if (code === 62) esc = '&gt;';
		else if (code === 160) esc = '&nbsp;';
		else continue;
		out += value.slice(last, i) + esc;
		last = i + 1;
	}
	return last === 0 ? value : out + value.slice(last);
}

function escapeClosingScript(s: string): string {
	let idx = s.indexOf('</');
	if (idx === -1) return s;
	const len = s.length;
	let out = '';
	let last = 0;
	while (idx !== -1 && idx + 8 <= len) {
		if (
			(s.charCodeAt(idx + 2) | 32) === 115 &&
			(s.charCodeAt(idx + 3) | 32) === 99 &&
			(s.charCodeAt(idx + 4) | 32) === 114 &&
			(s.charCodeAt(idx + 5) | 32) === 105 &&
			(s.charCodeAt(idx + 6) | 32) === 112 &&
			(s.charCodeAt(idx + 7) | 32) === 116
		) {
			out += s.slice(last, idx) + '<\\/script';
			last = idx + 8;
			idx = s.indexOf('</', last);
		} else {
			idx = s.indexOf('</', idx + 2);
		}
	}
	return last === 0 ? s : out + s.slice(last);
}

function escapeClosingStyle(s: string): string {
	let idx = s.indexOf('</');
	if (idx === -1) return s;
	const len = s.length;
	let out = '';
	let last = 0;
	while (idx !== -1 && idx + 7 <= len) {
		if (
			(s.charCodeAt(idx + 2) | 32) === 115 &&
			(s.charCodeAt(idx + 3) | 32) === 116 &&
			(s.charCodeAt(idx + 4) | 32) === 121 &&
			(s.charCodeAt(idx + 5) | 32) === 108 &&
			(s.charCodeAt(idx + 6) | 32) === 101
		) {
			out += s.slice(last, idx) + '<\\/style';
			last = idx + 7;
			idx = s.indexOf('</', last);
		} else {
			idx = s.indexOf('</', idx + 2);
		}
	}
	return last === 0 ? s : out + s.slice(last);
}

function serializeNodeTo(
	node: VirtualNode,
	serializableShadowRoots = false,
	shadowRootsSet: Set<VirtualShadowRoot> | null = null,
): string {
	const nt = node.nodeType;
	if (nt === NODE_TYPE.TEXT_NODE) {
		const data = (node as VirtualText).data;
		const parent = node._parentNode;
		if (parent !== null && parent.nodeType === NODE_TYPE.ELEMENT_NODE) {
			const pName = (parent as VirtualElement).localName;
			if (pName === 'script') {
				return escapeClosingScript(data);
			}
			if (pName === 'style') {
				return escapeClosingStyle(data);
			}
			if (
				pName === 'xmp' ||
				pName === 'iframe' ||
				pName === 'noembed' ||
				pName === 'noframes' ||
				pName === 'plaintext'
			) {
				return data;
			}
		}
		return escapeText(data);
	}
	if (nt === 4) {
		return '<![CDATA[' + (node as VirtualCDATASection).data + ']]>';
	}
	if (nt === NODE_TYPE.COMMENT_NODE) {
		const data = (node as VirtualComment).data;
		let safe = data;
		let close = data.indexOf('--');
		if (close !== -1) {
			const dLen = data.length;
			let buf = '';
			let last = 0;
			while (close !== -1) {
				if (close + 2 < dLen && data.charCodeAt(close + 2) === 62) {
					buf += data.slice(last, close) + '--&gt;';
					last = close + 3;
					close = data.indexOf('--', last);
				} else if (
					close + 3 < dLen &&
					data.charCodeAt(close + 2) === 33 &&
					data.charCodeAt(close + 3) === 62
				) {
					buf += data.slice(last, close) + '--&gt;';
					last = close + 4;
					close = data.indexOf('--', last);
				} else {
					close = data.indexOf('--', close + 1);
				}
			}
			if (last !== 0) safe = buf + data.slice(last);
		}
		return '<!--' + safe + '-->';
	}
	if (nt === NODE_TYPE.ELEMENT_NODE) {
		const el = node as VirtualElement;
		const name = el.localName;
		let out = '<' + name;
		const rawAttrs = (el as unknown as { attrs: Map<string, string> | null })
			.attrs;
		if (rawAttrs !== null && rawAttrs.size > 0) {
			for (const [k, v] of rawAttrs) {
				out += ' ' + k + '="' + escapeAttr(v) + '"';
			}
		}
		out += '>';
		if (isVoidElement(name)) {
			return out;
		}
		const sr = el._vdomShadowRoot;
		if (
			sr !== null &&
			((serializableShadowRoots && sr.serializable) ||
				(shadowRootsSet !== null && shadowRootsSet.has(sr)))
		) {
			out += '<template shadowrootmode="' + sr.mode + '"';
			if (sr.delegatesFocus) out += ' shadowrootdelegatesfocus=""';
			if (sr.clonable) out += ' shadowrootclonable=""';
			if (sr.serializable) out += ' shadowrootserializable=""';
			if (sr.slotAssignment === 'manual')
				out += ' shadowrootslotassignment="manual"';
			out += '>';
			const srChildren = sr._childNodes;
			for (let i = 0; i < srChildren.length; i++) {
				out += serializeNodeTo(
					srChildren[i],
					serializableShadowRoots,
					shadowRootsSet,
				);
			}
			out += '</template>';
		}
		const children =
			name === 'template' && el.content
				? el.content._childNodes
				: el._childNodes;
		for (let i = 0; i < children.length; i++) {
			out += serializeNodeTo(
				children[i],
				serializableShadowRoots,
				shadowRootsSet,
			);
		}
		return out + '</' + name + '>';
	}
	let out = '';
	const children = node._childNodes;
	for (let i = 0; i < children.length; i++) {
		out += serializeNodeTo(
			children[i],
			serializableShadowRoots,
			shadowRootsSet,
		);
	}
	return out;
}

function serializeGetHTMLChildren(
	node: VirtualNode,
	options?: VirtualGetHTMLOptions,
): string {
	const serializable = Boolean(options?.serializableShadowRoots);
	const rawRoots = options?.shadowRoots;
	let rootsSet: Set<VirtualShadowRoot> | null = null;
	if (rawRoots !== undefined) {
		for (const sr of rawRoots) {
			if (rootsSet === null) rootsSet = new Set();
			rootsSet.add(sr);
		}
	}
	if (!serializable && rootsSet === null) {
		return serializeChildren(node);
	}
	const children = node._childNodes;
	if (children.length === 0) return '';
	let out = '';
	for (let i = 0; i < children.length; i++) {
		out += serializeNodeTo(children[i], serializable, rootsSet);
	}
	return out;
}

export function serializeNode(node: VirtualNode): string {
	return serializeNodeTo(node);
}

export function serializeChildren(node: VirtualNode): string {
	const children = node._childNodes;
	if (children.length === 0) return '';
	let out = '';
	for (let i = 0; i < children.length; i++) {
		out += serializeNodeTo(children[i]);
	}
	return out;
}

export function parseHTMLFragment(
	html: string,
	doc: VirtualDocument,
	contextNamespace?: string | null,
	shadowHost?: VirtualElement,
	skipDetachedRegister?: boolean,
): VirtualDocumentFragment {
	const fragment = doc.createDocumentFragment();
	parseHTMLInto(
		html,
		fragment,
		doc,
		contextNamespace,
		shadowHost,
		skipDetachedRegister,
	);
	return fragment;
}

const ADJUST_SVG_TAGS: Readonly<Record<string, string>> = Object.assign(
	Object.create(null) as Record<string, string>,
	{
		altglyph: 'altGlyph',
		altglyphdef: 'altGlyphDef',
		altglyphitem: 'altGlyphItem',
		animatecolor: 'animateColor',
		animatemotion: 'animateMotion',
		animatetransform: 'animateTransform',
		clippath: 'clipPath',
		feblend: 'feBlend',
		fecolormatrix: 'feColorMatrix',
		fecomponenttransfer: 'feComponentTransfer',
		fecomposite: 'feComposite',
		feconvolvematrix: 'feConvolveMatrix',
		fediffuselighting: 'feDiffuseLighting',
		fedisplacementmap: 'feDisplacementMap',
		fedistantlight: 'feDistantLight',
		fedropshadow: 'feDropShadow',
		feflood: 'feFlood',
		fefunca: 'feFuncA',
		fefuncb: 'feFuncB',
		fefuncg: 'feFuncG',
		fefuncr: 'feFuncR',
		fegaussianblur: 'feGaussianBlur',
		feimage: 'feImage',
		femerge: 'feMerge',
		femergenode: 'feMergeNode',
		femorphology: 'feMorphology',
		feoffset: 'feOffset',
		fepointlight: 'fePointLight',
		fespecularlighting: 'feSpecularLighting',
		fespotlight: 'feSpotLight',
		fetile: 'feTile',
		feturbulence: 'feTurbulence',
		foreignobject: 'foreignObject',
		glyphref: 'glyphRef',
		lineargradient: 'linearGradient',
		radialgradient: 'radialGradient',
		textpath: 'textPath',
	},
);

const ADJUST_SVG_ATTRS: Readonly<Record<string, string>> = Object.assign(
	Object.create(null) as Record<string, string>,
	{
		attributename: 'attributeName',
		attributetype: 'attributeType',
		basefrequency: 'baseFrequency',
		baseprofile: 'baseProfile',
		calcmode: 'calcMode',
		clippathunits: 'clipPathUnits',
		diffuseconstant: 'diffuseConstant',
		edgemode: 'edgeMode',
		filterunits: 'filterUnits',
		glyphref: 'glyphRef',
		gradienttransform: 'gradientTransform',
		gradientunits: 'gradientUnits',
		kernelmatrix: 'kernelMatrix',
		kernelunitlength: 'kernelUnitLength',
		keypoints: 'keyPoints',
		keysplines: 'keySplines',
		keytimes: 'keyTimes',
		lengthadjust: 'lengthAdjust',
		limitingconeangle: 'limitingConeAngle',
		markerheight: 'markerHeight',
		markerunits: 'markerUnits',
		markerwidth: 'markerWidth',
		maskcontentunits: 'maskContentUnits',
		maskunits: 'maskUnits',
		numoctaves: 'numOctaves',
		pathlength: 'pathLength',
		patterncontentunits: 'patternContentUnits',
		patterntransform: 'patternTransform',
		patternunits: 'patternUnits',
		pointsatx: 'pointsAtX',
		pointsaty: 'pointsAtY',
		pointsatz: 'pointsAtZ',
		preservealpha: 'preserveAlpha',
		preserveaspectratio: 'preserveAspectRatio',
		primitiveunits: 'primitiveUnits',
		refx: 'refX',
		refy: 'refY',
		repeatcount: 'repeatCount',
		repeatdur: 'repeatDur',
		requiredextensions: 'requiredExtensions',
		requiredfeatures: 'requiredFeatures',
		specularconstant: 'specularConstant',
		specularexponent: 'specularExponent',
		spreadmethod: 'spreadMethod',
		startoffset: 'startOffset',
		stddeviation: 'stdDeviation',
		stitchtiles: 'stitchTiles',
		surfacescale: 'surfaceScale',
		systemlanguage: 'systemLanguage',
		tablevalues: 'tableValues',
		targetx: 'targetX',
		targety: 'targetY',
		textlength: 'textLength',
		viewbox: 'viewBox',
		viewtarget: 'viewTarget',
		xchannelselector: 'xChannelSelector',
		ychannelselector: 'yChannelSelector',
		zoomandpan: 'zoomAndPan',
	},
);

function isParseHeadTag(tag: string): boolean {
	return (
		tag === 'title' ||
		tag === 'meta' ||
		tag === 'link' ||
		tag === 'style' ||
		tag === 'base'
	);
}

function normalizeCrLf(raw: string): string {
	let idx = raw.indexOf('\r');
	if (idx === -1) return raw;
	const len = raw.length;
	let out = '';
	let last = 0;
	while (idx !== -1) {
		out += raw.slice(last, idx) + '\n';
		last = idx + 1 < len && raw.charCodeAt(idx + 1) === 10 ? idx + 2 : idx + 1;
		idx = raw.indexOf('\r', last);
	}
	return out + raw.slice(last);
}

export function parseHTMLDocument(
	html: string,
	url = 'about:blank',
): VirtualDocument {
	const doc = new VirtualDocument({ url });
	const normalized = typeof html === 'string' ? normalizeCrLf(html) : html;
	parseHTMLDocumentInto(normalized, doc);
	return doc;
}

function parseHTMLDocumentInto(html: string, doc: VirtualDocument): void {
	const frag = parseHTMLFragment(html, doc);
	let htmlEl: VirtualElement | null = null;
	for (const child of frag.childNodes) {
		if (child instanceof VirtualElement && child.localName === 'html') {
			htmlEl = child;
			break;
		}
	}

	if (htmlEl) {
		const fragChildren = frag.childNodes.slice();
		const htmlIdx = fragChildren.indexOf(htmlEl);
		doc.appendChild(htmlEl);
		const hadHead = !!doc.head;
		const hadBody = !!doc.body;
		const head = doc.head ?? doc.createElement('head');
		if (!hadHead) {
			htmlEl.insertBefore(head, htmlEl.firstChild);
		}
		const body = doc.body ?? doc.createElement('body');
		if (!hadBody) {
			htmlEl.appendChild(body);
		}
		// HTML5 §13.2.6.4.4 / §13.2.6.4.6 / §13.2.6.4.19 / §13.2.6.4.22:
		// when <head> or <body> is omitted (e.g. openbsd.org/faq/), partition
		// direct children of <html> so leading metadata tags move into <head>
		// and content from the first non-head node onward moves into <body>.
		// Also foster trailing streaming SSR chunks after </body> and </html>
		// (e.g. Reddit <template for="..."> and <suspense-replace>) into <body>.
		const htmlChildren = htmlEl.childNodes.slice();
		let seenBodyContent = false;
		for (const extra of htmlChildren) {
			if (extra === head) continue;
			if (extra === body) {
				seenBodyContent = true;
				continue;
			}
			if (
				extra instanceof VirtualElement &&
				(extra.localName === 'head' || extra.localName === 'body')
			) {
				continue;
			}
			if (
				!seenBodyContent &&
				extra instanceof VirtualElement &&
				isParseHeadTag(extra.localName)
			) {
				head.appendChild(extra);
			} else if (
				extra instanceof VirtualElement ||
				(extra instanceof VirtualText && hasNonWhitespaceText(extra.data))
			) {
				seenBodyContent = true;
				body.appendChild(extra);
			} else if (
				extra instanceof VirtualText &&
				!hasNonWhitespaceText(extra.data)
			) {
				// HTML5 §13.2.6.4.3 / §13.2.6.4.19: drop inter-element whitespace before
				// <body> so `html.firstChild` is `<head>`, and foster trailing whitespace
				// after `</body>` into `<body>` (prevents React #418 args[]=HTML).
				if (seenBodyContent) {
					body.appendChild(extra);
				} else if (extra.parentNode === htmlEl) {
					htmlEl.removeChild(extra);
				}
			} else if (seenBodyContent && !hadBody) {
				body.appendChild(extra);
			}
		}
		for (let i = htmlIdx + 1; i < fragChildren.length; i++) {
			const trailing = fragChildren[i];
			if (trailing instanceof VirtualElement) {
				body.appendChild(trailing);
			} else if (
				trailing instanceof VirtualText &&
				hasNonWhitespaceText(trailing.data)
			) {
				body.appendChild(trailing);
			}
		}
		return;
	}

	htmlEl = doc.createElement('html');
	const head = doc.createElement('head');
	const body = doc.createElement('body');
	htmlEl.appendChild(head);
	htmlEl.appendChild(body);
	doc.appendChild(htmlEl);

	const moving = frag.childNodes.slice();
	let seenBodyContent = false;
	for (const child of moving) {
		if (child instanceof VirtualElement && child.localName === 'head') {
			for (const [k, v] of child._attrMap) {
				head.setAttribute(k, v);
			}
			for (const hc of child.childNodes.slice()) {
				head.appendChild(hc);
			}
		} else if (child instanceof VirtualElement && child.localName === 'body') {
			seenBodyContent = true;
			for (const [k, v] of child._attrMap) {
				body.setAttribute(k, v);
			}
			for (const bc of child.childNodes.slice()) {
				body.appendChild(bc);
			}
		} else if (
			!seenBodyContent &&
			child instanceof VirtualElement &&
			isParseHeadTag(child.localName)
		) {
			head.appendChild(child);
		} else {
			if (
				child instanceof VirtualElement ||
				(child instanceof VirtualText && hasNonWhitespaceText(child.data))
			) {
				seenBodyContent = true;
			}
			body.appendChild(child);
		}
	}
}

function isAsciiSpace(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function isTagNameChar(c: number): boolean {
	return (
		(c >= 97 && c <= 122) ||
		(c >= 65 && c <= 90) ||
		(c >= 48 && c <= 57) ||
		c === 45 ||
		c === 58
	);
}

function isAttrNameStop(c: number): boolean {
	return isAsciiSpace(c) || c === 61 || c === 47 || c === 62;
}

function findRawTextEnd(html: string, start: number, tagLower: string): number {
	const len = html.length;
	const tlen = tagLower.length;
	let i = start;
	while (i < len) {
		const lt = html.indexOf('<', i);
		if (lt < 0 || lt + 2 + tlen > len) return len;
		if (html.charCodeAt(lt + 1) === 47) {
			let matched = true;
			for (let k = 0; k < tlen; k++) {
				let c = html.charCodeAt(lt + 2 + k);
				if (c >= 65 && c <= 90) c += 32;
				if (c !== tagLower.charCodeAt(k)) {
					matched = false;
					break;
				}
			}
			if (matched) {
				const afterIdx = lt + 2 + tlen;
				if (afterIdx < len) {
					const after = html.charCodeAt(afterIdx);
					if (after === 62 || after === 47 || isAsciiSpace(after)) {
						return lt;
					}
				}
			}
		}
		i = lt + 1;
	}
	return len;
}

// HTML5 §13.2.6.5 foreign-content breakout start tags that exit SVG back to HTML.
const SVG_BREAKOUT_TAGS = new Set([
	'b',
	'big',
	'blockquote',
	'body',
	'br',
	'center',
	'code',
	'dd',
	'div',
	'dl',
	'dt',
	'em',
	'embed',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'head',
	'hr',
	'i',
	'img',
	'li',
	'listing',
	'menu',
	'meta',
	'nobr',
	'ol',
	'p',
	'pre',
	'ruby',
	's',
	'small',
	'span',
	'strong',
	'strike',
	'sub',
	'sup',
	'table',
	'tt',
	'u',
	'ul',
	'var',
]);

function findOpenHtmlElement(
	stack: VirtualNode[],
	container: VirtualNode,
): VirtualElement | null {
	for (let i = stack.length - 1; i >= 0; i--) {
		const node = stack[i];
		if (
			node instanceof VirtualShadowRoot ||
			(node instanceof VirtualElement && node.localName === 'template')
		) {
			return null;
		}
		if (
			node instanceof VirtualElement &&
			node.localName === 'html' &&
			node.namespaceURI === HTML_NS
		) {
			return node;
		}
	}
	if (stack.length === 1 && !(container instanceof VirtualElement)) {
		const children = container._childNodes;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (
				child instanceof VirtualElement &&
				child.localName === 'html' &&
				child.namespaceURI === HTML_NS
			) {
				return child;
			}
		}
	}
	return null;
}

const P_IMPLICIT_CLOSERS = new Set([
	'address',
	'article',
	'aside',
	'blockquote',
	'dd',
	'details',
	'dialog',
	'div',
	'dl',
	'dt',
	'fieldset',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'hgroup',
	'hr',
	'li',
	'main',
	'nav',
	'ol',
	'p',
	'pre',
	'search',
	'section',
	'table',
	'ul',
]);

function isHeadingTag(tag: string): boolean {
	return (
		tag.length === 2 &&
		tag.charCodeAt(0) === 104 &&
		tag.charCodeAt(1) >= 49 &&
		tag.charCodeAt(1) <= 54
	);
}

function isAnchorScopeBoundary(tag: string): boolean {
	switch (tag) {
		case 'table':
		case 'template':
		case 'td':
		case 'th':
		case 'caption':
		case 'object':
		case 'marquee':
		case 'applet':
		case 'foreignobject':
			return true;
		default:
			return false;
	}
}

function applyImplicitOpenRules(
	tagName: string,
	stack: VirtualNode[],
	elDoc: VirtualDocument,
	inSvg: boolean,
	createdElements: VirtualElement[] | null,
	templateDepth: number,
): boolean {
	if (inSvg || stack.length <= 1) return false;
	let changed = false;
	if (tagName === 'a' || tagName === 'button') {
		for (let i = stack.length - 1; i >= 1; i--) {
			const node = stack[i];
			if (!(node instanceof VirtualElement)) break;
			if (node.namespaceURI !== HTML_NS) break;
			const name = node.localName;
			if (name === tagName) {
				stack.length = i;
				changed = true;
				break;
			}
			if (isAnchorScopeBoundary(name)) break;
		}
	}
	while (stack.length > 1) {
		const top = stack[stack.length - 1];
		if (!(top instanceof VirtualElement)) break;
		const topTag = top.localName;
		if (topTag === 'p' && P_IMPLICIT_CLOSERS.has(tagName)) {
			stack.pop();
			changed = true;
			continue;
		}
		if (topTag === 'li' && tagName === 'li') {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			(topTag === 'dt' || topTag === 'dd') &&
			(tagName === 'dt' || tagName === 'dd')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			topTag === 'option' &&
			(tagName === 'option' || tagName === 'optgroup')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (topTag === 'optgroup' && tagName === 'optgroup') {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			(topTag === 'td' || topTag === 'th') &&
			(tagName === 'td' ||
				tagName === 'th' ||
				tagName === 'tr' ||
				tagName === 'thead' ||
				tagName === 'tbody' ||
				tagName === 'tfoot')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			topTag === 'tr' &&
			(tagName === 'tr' ||
				tagName === 'thead' ||
				tagName === 'tbody' ||
				tagName === 'tfoot')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			(topTag === 'thead' || topTag === 'tbody' || topTag === 'tfoot') &&
			(tagName === 'thead' || tagName === 'tbody' || tagName === 'tfoot')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (isHeadingTag(topTag) && isHeadingTag(tagName)) {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			(topTag === 'rp' || topTag === 'rt') &&
			(tagName === 'rp' || tagName === 'rt')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (
			topTag === 'caption' &&
			(tagName === 'tr' ||
				tagName === 'thead' ||
				tagName === 'tbody' ||
				tagName === 'tfoot' ||
				tagName === 'td' ||
				tagName === 'th' ||
				tagName === 'caption' ||
				tagName === 'colgroup' ||
				tagName === 'col')
		) {
			stack.pop();
			changed = true;
			continue;
		}
		if (topTag === 'colgroup' && tagName !== 'col' && tagName !== 'template') {
			stack.pop();
			changed = true;
			continue;
		}
		if (topTag === 'table' && tagName === 'tr') {
			const tbody = elDoc._createElementTrusted('tbody', HTML_NS);
			top.appendChild(tbody);
			if (createdElements && templateDepth === 0) {
				createdElements.push(tbody);
			}
			stack.push(tbody);
			return true;
		}
		break;
	}
	return changed;
}

function parseHTMLInto(
	html: string,
	container: VirtualNode,
	doc: VirtualDocument,
	contextNamespace?: string | null,
	shadowHost?: VirtualElement,
	skipDetachedRegister?: boolean,
): void {
	html = String(html ?? '');
	const len = html.length;
	if (len === 0) return;
	// Always use the zero-copy html.slice() tokenizer here: the WASM token
	// buffer copies UTF-8 bytes and decodes slices back into JS strings, which
	// measured ~26% slower on 77 KB HTML documents.

	const stack: VirtualNode[] = [container];
	let templateDepth = 0;
	const startInertDepth = doc._inertTemplateDepth;
	const createdElements: VirtualElement[] | null = doc._onParsedElementsReady
		? []
		: null;
	let shadowDepth =
		container instanceof VirtualShadowRoot ||
		(doc._shadowRoots.size > 0 &&
			container.getRootNode() instanceof VirtualShadowRoot)
			? 1
			: 0;
	let pos = 0;
	const prevSkipDetached = doc._skipDetachedRegister;
	const skipDetached = true;
	doc._skipDetachedRegister = true;
	doc._inHtmlParseDepth++;
	try {
		while (pos < len) {
			let current = stack[stack.length - 1];
			const curEl = current.nodeType === 1 ? (current as VirtualElement) : null;
			let target =
				curEl !== null && curEl.localName === 'template' && curEl.content
					? curEl.content
					: current;

			if (
				curEl !== null &&
				isRawTextElement(curEl.localName) &&
				(curEl.namespaceURI !== SVG_NS || curEl.localName !== 'title')
			) {
				const endIdx = findRawTextEnd(html, pos, curEl.localName);
				if (endIdx > pos) {
					const raw = html.slice(pos, endIdx);
					const data =
						(curEl.localName === 'textarea' || curEl.localName === 'title') &&
						raw.indexOf('&') >= 0
							? decodeEntities(raw)
							: raw;
					if (curEl.localName === 'script') {
						const prevSuppress = doc._suppressTextMutations;
						doc._suppressTextMutations = true;
						try {
							curEl.appendChild(doc.createTextNode(data));
						} finally {
							doc._suppressTextMutations = prevSuppress;
						}
					} else {
						curEl.appendChild(doc.createTextNode(data));
					}
				}
				if (endIdx < len) {
					const gt = html.indexOf('>', endIdx);
					pos = gt >= 0 ? gt + 1 : len;
					stack.pop();
				} else {
					pos = len;
				}
				continue;
			}

			const lt = html.indexOf('<', pos);
			if (lt < 0) {
				const rawText = html.slice(pos);
				const text =
					rawText.indexOf('&') >= 0 ? decodeEntities(rawText) : rawText;
				if (text) target.appendChild(doc.createTextNode(text));
				break;
			}

			if (lt > pos) {
				const rawText = html.slice(pos, lt);
				const text =
					rawText.indexOf('&') >= 0 ? decodeEntities(rawText) : rawText;
				if (text) {
					const textDoc =
						templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
					target.appendChild(textDoc.createTextNode(text));
				}
				pos = lt;
			}

			const nextCode = html.charCodeAt(pos + 1);

			// Comment: <!-- ... -->
			if (
				nextCode === 33 &&
				html.charCodeAt(pos + 2) === 45 &&
				html.charCodeAt(pos + 3) === 45
			) {
				const commentDoc =
					templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
				// HTML 13.2.5.42/43: abrupt closing of empty comment <!--> and <!--->.
				if (html.charCodeAt(pos + 4) === 62) {
					target.appendChild(commentDoc.createComment(''));
					pos += 5;
					continue;
				}
				if (
					html.charCodeAt(pos + 4) === 45 &&
					html.charCodeAt(pos + 5) === 62
				) {
					target.appendChild(commentDoc.createComment(''));
					pos += 6;
					continue;
				}
				const endNormal = html.indexOf('-->', pos + 4);
				const endBang = html.indexOf('--!>', pos + 4);
				let end = endNormal;
				let closeLen = 3;
				if (endBang >= 0 && (endNormal < 0 || endBang < endNormal)) {
					end = endBang;
					closeLen = 4;
				}
				if (end < 0) {
					target.appendChild(commentDoc.createComment(html.slice(pos + 4)));
					break;
				}
				target.appendChild(commentDoc.createComment(html.slice(pos + 4, end)));
				pos = end + closeLen;
				continue;
			}

			// Bogus comment: <? ... >
			// Per HTML5 §13.2.5.43 (bogus comment state), `<?...>` produces a
			// Comment node whose data includes the leading `?`. Lit's ChildPart
			// template marker relies on `<?lit$...$>`.
			if (nextCode === 63) {
				const commentDoc =
					templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
				const end = html.indexOf('>', pos + 2);
				if (end < 0) {
					target.appendChild(commentDoc.createComment(html.slice(pos + 1)));
					break;
				}
				target.appendChild(commentDoc.createComment(html.slice(pos + 1, end)));
				pos = end + 1;
				continue;
			}

			// DOCTYPE or other markup declaration: <! ... >
			if (nextCode === 33) {
				const gt = html.indexOf('>', pos + 2);
				pos = gt >= 0 ? gt + 1 : len;
				continue;
			}

			// Closing tag: </tag>
			if (nextCode === 47) {
				const gt = html.indexOf('>', pos + 2);
				const endPos = gt >= 0 ? gt : len;
				let hasUpperOrSpace = false;
				for (let ci = pos + 2; ci < endPos; ci++) {
					const cc = html.charCodeAt(ci);
					if ((cc >= 65 && cc <= 90) || cc <= 32 || cc >= 127) {
						hasUpperOrSpace = true;
						break;
					}
				}
				const rawClose = html.slice(pos + 2, endPos);
				const tagName = hasUpperOrSpace
					? rawClose.trim().toLowerCase()
					: rawClose;
				pos = gt >= 0 ? gt + 1 : len;
				if (
					tagName === 'br' &&
					!(
						current instanceof VirtualElement &&
						(current.namespaceURI === SVG_NS ||
							current.namespaceURI === MATHML_NS)
					)
				) {
					const elDoc =
						templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
					const br = elDoc._createElementTrusted('br', HTML_NS);
					target.appendChild(br);
					if (createdElements && templateDepth === 0) {
						createdElements.push(br);
					}
					continue;
				}
				const isHtmlP =
					tagName === 'p' &&
					!(
						current instanceof VirtualElement &&
						(current.namespaceURI === SVG_NS ||
							current.namespaceURI === MATHML_NS)
					);
				let foundClose = false;
				for (let i = stack.length - 1; i >= 1; i--) {
					const node = stack[i];
					if (
						isHtmlP &&
						node instanceof VirtualElement &&
						node.localName !== 'p' &&
						(node.namespaceURI !== HTML_NS ||
							node.localName === 'button' ||
							isAnchorScopeBoundary(node.localName))
					) {
						break;
					}
					if (
						(node instanceof VirtualElement &&
							(node.localName === tagName ||
								(node.namespaceURI === SVG_NS &&
									node.localName.toLowerCase() === tagName))) ||
						(tagName === 'template' && node instanceof VirtualShadowRoot)
					) {
						for (let j = stack.length - 1; j >= i; j--) {
							const popped = stack[j];
							if (
								popped instanceof VirtualElement &&
								popped.localName === 'template'
							) {
								templateDepth--;
								doc._inertTemplateDepth = Math.max(
									startInertDepth,
									doc._inertTemplateDepth - 1,
								);
							} else if (popped instanceof VirtualShadowRoot) {
								shadowDepth--;
							}
						}
						stack.length = i;
						foundClose = true;
						break;
					}
				}
				if (isHtmlP && !foundClose) {
					const elDoc =
						templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
					const pEl = elDoc._createElementTrusted('p', HTML_NS);
					target.appendChild(pEl);
					if (createdElements && templateDepth === 0) {
						createdElements.push(pEl);
					}
				}
				continue;
			}

			// Opening tag: <tag attr="val" ...>
			let p = pos + 1;
			let tagHasUpper = false;
			const firstTagChar = p < len ? html.charCodeAt(p) : 0;
			if (firstTagChar >= 97 && firstTagChar <= 122) {
				p++;
				while (p < len) {
					const tc = html.charCodeAt(p);
					if (!isTagNameChar(tc)) break;
					if (tc >= 65 && tc <= 90) tagHasUpper = true;
					p++;
				}
			} else if (firstTagChar >= 65 && firstTagChar <= 90) {
				tagHasUpper = true;
				p++;
				while (p < len && isTagNameChar(html.charCodeAt(p))) {
					p++;
				}
			}
			if (p === pos + 1) {
				// Bare '<' in text.
				const textDoc =
					templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
				target.appendChild(textDoc.createTextNode('<'));
				pos++;
				continue;
			}

			const rawTagName = html.slice(pos + 1, p);
			const tagName = tagHasUpper ? rawTagName.toLowerCase() : rawTagName;
			if (
				SVG_BREAKOUT_TAGS.has(tagName) &&
				current instanceof VirtualElement &&
				((tagName !== 'svg' &&
					current.namespaceURI === SVG_NS &&
					!isSvgHtmlIntegrationPoint(current.localName)) ||
					(tagName !== 'math' &&
						current.namespaceURI === MATHML_NS &&
						!isMathMlTextIntegrationPoint(current.localName)))
			) {
				while (stack.length > 1) {
					const top = stack[stack.length - 1];
					if (
						top instanceof VirtualElement &&
						((top.namespaceURI === SVG_NS &&
							!isSvgHtmlIntegrationPoint(top.localName)) ||
							(top.namespaceURI === MATHML_NS &&
								!isMathMlTextIntegrationPoint(top.localName)))
					) {
						stack.pop();
					} else {
						break;
					}
				}
				current = stack[stack.length - 1];
				target =
					current.nodeType === 1 &&
					(current as VirtualElement).localName === 'template' &&
					(current as VirtualElement).content
						? (current as VirtualElement).content!
						: current;
			}
			const inSvg =
				tagName === 'svg' ||
				(current.nodeType === 1
					? (current as VirtualElement).namespaceURI === SVG_NS &&
						!isSvgHtmlIntegrationPoint((current as VirtualElement).localName)
					: current === container && contextNamespace === SVG_NS);
			const inMathMl =
				!inSvg &&
				(tagName === 'math' ||
					(current.nodeType === 1
						? (current as VirtualElement).namespaceURI === MATHML_NS &&
							(!isMathMlTextIntegrationPoint(
								(current as VirtualElement).localName,
							) ||
								tagName === 'mglyph' ||
								tagName === 'malignmark')
						: current === container && contextNamespace === MATHML_NS));
			const elDoc =
				templateDepth > 0 ? doc._getTemplateContentsOwnerDocument() : doc;
			// HTML5 §13.2.6.4.4 / §13.2.6.4.7: a duplicate <html> start tag merges
			// any missing attributes onto the existing open <html> element instead
			// of nesting a second <html> child.
			const existingHtml =
				tagName === 'html' && !inSvg && !inMathMl
					? findOpenHtmlElement(stack, container)
					: null;
			const adjustedTag = inSvg
				? (ADJUST_SVG_TAGS[tagName] ?? tagName)
				: tagName;
			const el =
				existingHtml ??
				elDoc._createElementTrusted(
					adjustedTag,
					inSvg ? SVG_NS : inMathMl ? MATHML_NS : HTML_NS,
				);
			let selfClosing = false;

			while (p < len) {
				while (p < len && isAsciiSpace(html.charCodeAt(p))) p++;
				if (p >= len) break;
				const ch = html.charCodeAt(p);
				if (ch === 62) {
					p++;
					break;
				}
				if (ch === 47 && html.charCodeAt(p + 1) === 62) {
					selfClosing = true;
					p += 2;
					break;
				}

				const nameStart = p;
				let attrHasUpper = false;
				while (p < len) {
					const ac = html.charCodeAt(p);
					if (isAttrNameStop(ac)) break;
					if (ac >= 65 && ac <= 90) attrHasUpper = true;
					p++;
				}
				const rawAttrSlice = html.slice(nameStart, p);
				const rawAttrName = attrHasUpper
					? rawAttrSlice.toLowerCase()
					: rawAttrSlice;
				if (!rawAttrName) {
					p++;
					continue;
				}
				const attrName = inSvg
					? (ADJUST_SVG_ATTRS[rawAttrName] ?? rawAttrName)
					: inMathMl && rawAttrName === 'definitionurl'
						? 'definitionURL'
						: rawAttrName;

				while (p < len && isAsciiSpace(html.charCodeAt(p))) p++;
				let attrValue = '';
				if (p < len && html.charCodeAt(p) === 61) {
					p++;
					while (p < len && isAsciiSpace(html.charCodeAt(p))) p++;
					const qCode = p < len ? html.charCodeAt(p) : 0;
					if (qCode === 34 || qCode === 39) {
						const q = qCode === 34 ? '"' : "'";
						p++;
						const valStart = p;
						const endQ = html.indexOf(q, p);
						if (endQ < 0) {
							const rawAttr = html.slice(valStart);
							attrValue =
								rawAttr.indexOf('&') >= 0
									? decodeEntities(rawAttr, true)
									: rawAttr;
							p = len;
						} else {
							const rawAttr = html.slice(valStart, endQ);
							attrValue =
								rawAttr.indexOf('&') >= 0
									? decodeEntities(rawAttr, true)
									: rawAttr;
							p = endQ + 1;
						}
					} else {
						const valStart = p;
						while (p < len) {
							const vc = html.charCodeAt(p);
							if (isAsciiSpace(vc) || vc === 62) break;
							p++;
						}
						const rawAttr = html.slice(valStart, p);
						attrValue =
							rawAttr.indexOf('&') >= 0
								? decodeEntities(rawAttr, true)
								: rawAttr;
					}
				}
				if (
					!(existingHtml
						? el._hasAttributeInternal(attrName)
						: el._hasRawAttr(attrName))
				) {
					el._setAttributeInternal(attrName, attrValue);
				}
			}

			pos = p;
			if (existingHtml) {
				continue;
			}
			// Declarative Shadow DOM: <template shadowrootmode="open|closed">
			if (tagName === 'template' && el.hasAttribute('shadowrootmode')) {
				const srMode = (el.getAttribute('shadowrootmode') ?? '')
					.trim()
					.toLowerCase();
				const dsdHost =
					current instanceof VirtualElement
						? current.localName === 'template'
							? null
							: current
						: current === container && shadowHost
							? shadowHost
							: null;
				if (
					(srMode === 'open' || srMode === 'closed') &&
					dsdHost !== null &&
					dsdHost._vdomShadowRoot === null
				) {
					const rawSlotAssign = (
						el.getAttribute('shadowrootslotassignment') ?? ''
					)
						.trim()
						.toLowerCase();
					let sr: VirtualShadowRoot | null = null;
					try {
						sr = dsdHost.attachShadow({
							mode: srMode,
							delegatesFocus: el.hasAttribute('shadowrootdelegatesfocus'),
							clonable: el.hasAttribute('shadowrootclonable'),
							serializable: el.hasAttribute('shadowrootserializable'),
							slotAssignment: rawSlotAssign === 'manual' ? 'manual' : 'named',
							_declarative: true,
						});
					} catch {
						// Non-shadow-host elements fall back to an inert <template> per HTML 13.2.6.4.7.
					}
					if (sr) {
						if (!selfClosing) {
							stack.push(sr);
							shadowDepth++;
						}
						continue;
					}
				}
			}
			if (!inSvg && tagName === 'form') {
				let hasOpenForm = false;
				for (let i = stack.length - 1; i >= 1; i--) {
					const node = stack[i];
					if (node instanceof VirtualElement && node.localName === 'template') {
						break;
					}
					if (
						node instanceof VirtualElement &&
						node.namespaceURI === HTML_NS &&
						node.localName === 'form'
					) {
						hasOpenForm = true;
						break;
					}
				}
				if (hasOpenForm) {
					continue;
				}
			}
			if (createdElements && templateDepth === 0) {
				createdElements.push(el);
			}
			if (
				applyImplicitOpenRules(
					tagName,
					stack,
					elDoc,
					inSvg,
					createdElements,
					templateDepth,
				)
			) {
				const nextCurrent = stack[stack.length - 1];
				const nextTarget =
					nextCurrent instanceof VirtualElement &&
					nextCurrent.localName === 'template' &&
					nextCurrent.content
						? nextCurrent.content
						: nextCurrent;
				if (templateDepth === 0 && nextTarget._ownerDocument === elDoc) {
					nextTarget._appendParsedChild(el, elDoc);
				} else {
					nextTarget.appendChild(el);
				}
			} else if (templateDepth === 0 && target._ownerDocument === elDoc) {
				target._appendParsedChild(el, elDoc);
			} else {
				target.appendChild(el);
			}
			if (shadowDepth > 0 && tagName === 'slot') {
				scheduleSlotChangeEvent(el);
			}
			if (!(selfClosing && inSvg) && !isVoidElement(tagName)) {
				stack.push(el);
				if (tagName === 'template') {
					templateDepth++;
					doc._inertTemplateDepth++;
				} else if (
					!inSvg &&
					(tagName === 'pre' ||
						tagName === 'listing' ||
						tagName === 'textarea') &&
					pos < len &&
					html.charCodeAt(pos) === 10
				) {
					// HTML Living Standard 13.2.6.4.7: ignore a single leading LF.
					pos++;
				}
			}
		}
	} finally {
		if (skipDetached) doc._skipDetachedRegister = prevSkipDetached;
		doc._inertTemplateDepth = startInertDepth;
		doc._inHtmlParseDepth--;
		if (doc._inHtmlParseDepth === 0) {
			if (skipDetached) {
				doc._flushPendingDetachedNodesIfFull();
			} else {
				doc._flushPendingDetachedNodes();
			}
		}
		if (
			doc._inHtmlParseDepth === 0 &&
			createdElements &&
			createdElements.length > 0 &&
			doc._onParsedElementsReady
		) {
			doc._onParsedElementsReady(createdElements);
		}
	}
}

function parseCollectionIndex(prop: string | symbol): number {
	if (typeof prop !== 'string') return -1;
	const len = prop.length;
	if (len === 0) return -1;
	const c0 = prop.charCodeAt(0);
	if (c0 < 48 || c0 > 57) return -1;
	if (len === 1) return c0 - 48;
	if (c0 === 48) return -1;
	let n = c0 - 48;
	for (let i = 1; i < len; i++) {
		const c = prop.charCodeAt(i);
		if (c < 48 || c > 57) return -1;
		n = n * 10 + (c - 48);
	}
	return n <= 0x1fffffffffffff ? n : -1;
}

export class VirtualRadioNodeList implements Iterable<VirtualElement> {
	get [Symbol.toStringTag](): string {
		return 'RadioNodeList';
	}
	private readonly _getItems: () => readonly VirtualElement[];
	[index: number]: VirtualElement;

	constructor(
		source: readonly VirtualElement[] | (() => readonly VirtualElement[]),
	) {
		this._getItems =
			typeof source === 'function' ? source : () => source.slice();

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					const items = target._getItems();
					return idx < items.length ? items[idx] : undefined;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					return idx < target._getItems().length;
				}
				return Reflect.has(target, prop);
			},
		});
	}

	get length(): number {
		return this._getItems().length;
	}

	item(index: number): VirtualElement | null {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0) return null;
		const items = this._getItems();
		return idx < items.length ? items[idx] : null;
	}

	get value(): string {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			const el = items[i];
			if (el.localName === 'input' && el.checked) {
				const rawType = el.getAttribute('type');
				if (
					rawType !== null &&
					rawType.length === 5 &&
					(rawType === 'radio' ||
						((rawType.charCodeAt(0) | 32) === 114 &&
							rawType.toLowerCase() === 'radio'))
				) {
					const rawVal = (el as unknown as { value?: unknown }).value;
					return rawVal !== undefined && rawVal !== null
						? String(rawVal)
						: (el.getAttribute('value') ?? 'on');
				}
			}
		}
		return '';
	}

	set value(val: string) {
		const targetVal = String(val);
		const items = this._getItems();
		let matched = false;
		for (let i = 0; i < items.length; i++) {
			const el = items[i];
			if (el.localName === 'input') {
				const rawType = el.getAttribute('type');
				if (
					rawType === null ||
					rawType.length !== 5 ||
					(rawType !== 'radio' &&
						((rawType.charCodeAt(0) | 32) !== 114 ||
							rawType.toLowerCase() !== 'radio'))
				) {
					continue;
				}
				if (matched) {
					el.checked = false;
					continue;
				}
				const rawVal = (el as unknown as { value?: unknown }).value;
				const elVal =
					rawVal !== undefined && rawVal !== null
						? String(rawVal)
						: (el.getAttribute('value') ?? 'on');
				const isMatch = elVal === targetVal;
				el.checked = isMatch;
				if (isMatch) matched = true;
			}
		}
	}

	forEach(
		callback: (
			value: VirtualElement,
			key: number,
			parent: VirtualRadioNodeList,
		) => void,
		thisArg?: unknown,
	): void {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			callback.call(thisArg, items[i], i, this);
		}
	}

	*entries(): IterableIterator<[number, VirtualElement]> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield [i, items[i]];
		}
	}

	*keys(): IterableIterator<number> {
		const len = this._getItems().length;
		for (let i = 0; i < len; i++) {
			yield i;
		}
	}

	*values(): IterableIterator<VirtualElement> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield items[i];
		}
	}

	*[Symbol.iterator](): IterableIterator<VirtualElement> {
		yield* this.values();
	}
}

export class VirtualHTMLFormControlsCollection implements Iterable<VirtualElement> {
	get [Symbol.toStringTag](): string {
		return 'HTMLFormControlsCollection';
	}
	private readonly _getItems: () => readonly VirtualElement[];
	private _namedItemsRef: readonly VirtualElement[] | null = null;
	private _namedMap: Map<string, VirtualElement | VirtualElement[]> | null =
		null;
	[index: number]: VirtualElement;
	[name: string]: unknown;

	constructor(
		source: readonly VirtualElement[] | (() => readonly VirtualElement[]),
	) {
		this._getItems =
			typeof source === 'function' ? source : () => source.slice();

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					const items = target._getItems();
					return idx < items.length ? items[idx] : undefined;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					const named = target.namedItem(prop);
					if (named !== null) return named;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseCollectionIndex(prop);
				if (idx >= 0) {
					return idx < target._getItems().length;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					return target.namedItem(prop) !== null;
				}
				return Reflect.has(target, prop);
			},
		});
	}

	get length(): number {
		return this._getItems().length;
	}

	item(index: number): VirtualElement | null {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0) return null;
		const items = this._getItems();
		return idx < items.length ? items[idx] : null;
	}

	private _getNamedMap(
		items: readonly VirtualElement[],
	): Map<string, VirtualElement | VirtualElement[]> {
		// _collectFormElements returns the exact same array reference until _layoutMutationVersion changes.
		if (this._namedItemsRef === items && this._namedMap !== null) {
			return this._namedMap;
		}
		const map = new Map<string, VirtualElement | VirtualElement[]>();
		const add = (key: string, el: VirtualElement) => {
			const prev = map.get(key);
			if (prev === undefined) {
				map.set(key, el);
			} else if (Array.isArray(prev)) {
				prev.push(el);
			} else {
				map.set(key, [prev, el]);
			}
		};
		for (let i = 0; i < items.length; i++) {
			const el = items[i];
			const id = el.getAttribute('id');
			const name = el.getAttribute('name');
			if (id) add(id, el);
			if (name && name !== id) add(name, el);
		}
		this._namedItemsRef = items;
		this._namedMap = map;
		return map;
	}

	namedItem(name: string): VirtualElement | VirtualRadioNodeList | null {
		const key = String(name ?? '');
		if (!key) return null;
		const items = this._getItems();
		const entry = this._getNamedMap(items).get(key);
		if (entry === undefined) return null;
		if (Array.isArray(entry)) return new VirtualRadioNodeList(entry);
		return entry;
	}

	*[Symbol.iterator](): IterableIterator<VirtualElement> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield items[i];
		}
	}
}

const GLOBAL_EVENT_HANDLER_TYPES = [
	'abort',
	'animationend',
	'animationiteration',
	'animationstart',
	'auxclick',
	'beforeinput',
	'blur',
	'cancel',
	'canplay',
	'canplaythrough',
	'change',
	'click',
	'close',
	'compositionend',
	'compositionstart',
	'compositionupdate',
	'contextmenu',
	'copy',
	'cut',
	'dblclick',
	'drag',
	'dragend',
	'dragenter',
	'dragleave',
	'dragover',
	'dragstart',
	'drop',
	'durationchange',
	'emptied',
	'ended',
	'error',
	'focus',
	'focusin',
	'focusout',
	'gotpointercapture',
	'input',
	'invalid',
	'keydown',
	'keypress',
	'keyup',
	'load',
	'loadeddata',
	'loadedmetadata',
	'lostpointercapture',
	'mousedown',
	'mouseenter',
	'mouseleave',
	'mousemove',
	'mouseout',
	'mouseover',
	'mouseup',
	'paste',
	'pause',
	'play',
	'playing',
	'pointercancel',
	'pointerdown',
	'pointerenter',
	'pointerleave',
	'pointermove',
	'pointerout',
	'pointerover',
	'pointerup',
	'progress',
	'ratechange',
	'reset',
	'resize',
	'scroll',
	'seeked',
	'seeking',
	'select',
	'stalled',
	'submit',
	'suspend',
	'timeupdate',
	'toggle',
	'touchcancel',
	'touchend',
	'touchmove',
	'touchstart',
	'transitionend',
	'volumechange',
	'waiting',
	'wheel',
] as const;

function compileInlineEventHandler(
	element: VirtualElement,
	source: string,
): ((event: VirtualEvent) => unknown) | null {
	const win = element.ownerDocument?._windowObject as
		{ Function?: FunctionConstructor } | null | undefined;
	const fnCtor = typeof win?.Function === 'function' ? win.Function : Function;
	// On js2wasm, wrapping inline handlers in nested `with (__stompDoc) { with (this) }`
	// forces StompRealm's compartmentLowerer to bail out into `with (__scope__)` +
	// nested `with`, where js2wasm silently drops the body (breaking e.g.
	// `<script onload="window.deepPreloaderOnLoad()">`). Compile directly via
	// `fnCtor('event', source)` so compartmentLowerer pre-lowers it cleanly.
	if (
		typeof (globalThis as unknown as { __rw_lower_compartment_wasm?: unknown })
			.__rw_lower_compartment_wasm === 'function'
	) {
		try {
			return fnCtor('event', source) as (event: VirtualEvent) => unknown;
		} catch {
			return null;
		}
	}
	const scopedBody =
		'var __stompDoc = this && this.ownerDocument; ' +
		'var __stompForm = this && this.form; ' +
		'if (__stompDoc && __stompForm) { with (__stompDoc) { with (__stompForm) { with (this) {\n' +
		source +
		'\n} } } } else if (__stompDoc) { with (__stompDoc) { with (this) {\n' +
		source +
		'\n} } } else { with (this || {}) {\n' +
		source +
		'\n} }';
	try {
		return fnCtor('event', scopedBody) as (event: VirtualEvent) => unknown;
	} catch {
		try {
			return fnCtor('event', source) as (event: VirtualEvent) => unknown;
		} catch {
			return null;
		}
	}
}

export function installGlobalEventHandlerProperties(
	proto: object,
	force = false,
): void {
	for (const type of GLOBAL_EVENT_HANDLER_TYPES) {
		const prop = `on${type}`;
		if (!force && Object.prototype.hasOwnProperty.call(proto, prop)) continue;
		Object.defineProperty(proto, prop, {
			configurable: true,
			enumerable: true,
			get(this: VirtualEventTarget) {
				return this._getEventHandler(type);
			},
			set(this: VirtualEventTarget, value: unknown) {
				this._setEventHandler(type, value);
			},
		});
	}
}

installGlobalEventHandlerProperties(VirtualElement.prototype);
installGlobalEventHandlerProperties(VirtualDocument.prototype);

const VIRTUAL_TO_STRING_TAGS: ReadonlyArray<readonly [Function, string]> = [
	[VirtualAnimation, 'Animation'],
	[VirtualComment, 'Comment'],
	[VirtualCustomEvent, 'CustomEvent'],
	[VirtualDocument, 'Document'],
	[VirtualDocumentFragment, 'DocumentFragment'],
	[VirtualDocumentTimeline, 'DocumentTimeline'],
	[VirtualElement, 'Element'],
	[VirtualEvent, 'Event'],
	[VirtualEventTarget, 'EventTarget'],
	[VirtualKeyframeEffect, 'KeyframeEffect'],
	[VirtualMutationObserver, 'MutationObserver'],
	[VirtualNode, 'Node'],
	[VirtualSVGAnimatedString, 'SVGAnimatedString'],
	[VirtualShadowRoot, 'ShadowRoot'],
	[VirtualStyleDeclaration, 'CSSStyleDeclaration'],
	[VirtualText, 'Text'],
	[VirtualToggleEvent, 'ToggleEvent'],
	[VirtualTokenList, 'DOMTokenList'],
];
for (const [ctor, tag] of VIRTUAL_TO_STRING_TAGS) {
	Object.defineProperty(ctor.prototype, Symbol.toStringTag, {
		value: tag,
		configurable: true,
	});
}
