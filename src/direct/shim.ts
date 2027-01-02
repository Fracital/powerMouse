// Ultra-lightweight No-SW runtime shim installed directly into a same-origin
// iframe's Window by DirectLoader. Zero Service Worker, zero 466 KB inject
// bundle evaluation: shares the host's transport, response/JS cache,
// in-memory cookie jar, and compiled core.wasm directly across realms.

import {
	deobfuscateAttrName,
	deobfuscateClassList,
	deobfuscateCSS,
	deobfuscateHTMLTags,
	deobfuscateId,
	deobfuscateSelector,
	deobfuscateTagName,
	matchDynamicFilter,
	obfuscateAttrName,
	obfuscateClassList,
	obfuscateId,
	obfuscateSelector,
	obfuscateTagName,
	obfuscateToken,
	prepareDynamicSelector,
	type DynamicAttrFilter,
} from '../domObfuscate';
import {
	createDirectAccess,
	createVirtualLocation,
	type DirectLocation,
} from './access';
import {
	ATTR_FRAME_SRC,
	ATTR_FRAME_SRCDOC,
	ATTR_IMG_SRC,
	ATTR_LINK_HREF,
	ATTR_MEDIA_SRC,
	ATTR_POSTER,
	ATTR_RAW_NAME,
	ATTR_SCRIPT_CURSRC,
	ATTR_SCRIPT_INLINE,
	ATTR_SCRIPT_MODULE,
	ATTR_SCRIPT_SRC,
	ATTR_SRCSET,
	ATTR_SVG_IMAGE,
	isExternalUrl,
	isInternalAttr,
	isJsScriptType,
	isListIdrefAttr,
	isObfuscatedNameTag,
	isSafeFramePayload,
	isSingleIdrefAttr,
	isSvgUrlAttr,
	parseSrcset,
	shortSafeFrameToken,
	transformSvgUrlAttr,
} from './attrs';
import type { CachedResponse } from './cache';

export interface DirectFrameHandle {
	iframe: HTMLIFrameElement;
	readonly url: string;
	postMessage(data: unknown): void;
	destroy(): void;
}

export interface DirectFrameInitContext {
	url: string;
	isTop: boolean;
	frame: DirectFrameHandle;
}

export interface DirectErrorEvent {
	url: string;
	stage: 'fetch' | 'rewrite' | 'script' | 'mount';
	error: unknown;
}

export interface DirectHostBridge {
	apiName: string;
	obfuscateKey: string | null;
	frameBridge?: string;
	onFrameMessage?: (data: unknown, frame: DirectFrameHandle) => void;
	onOpen?: (url: string, target?: string, features?: string) => void;
	onNavigate?: (url: string, frame: DirectFrameHandle) => boolean | void;
	onFrameInit?: (win: Window, ctx: DirectFrameInitContext) => void;
	onError?: (err: DirectErrorEvent) => void;
	windowOrigins: WeakMap<Window, string>;
	windowLocations: WeakMap<Window, DirectLocation>;
	windowEvals: WeakMap<Window, (code: unknown) => unknown>;
	rawIframeNames: WeakMap<HTMLIFrameElement, string>;
	fetchRaw: (
		url: string,
		init?: {
			method?: string;
			headers?: Record<string, string>;
			body?: BodyInit | null;
			referrer?: string;
			origin?: string;
			signal?: AbortSignal;
		},
	) => Promise<CachedResponse>;
	fetchScript: (
		url: string,
		isModule?: boolean,
		signal?: AbortSignal,
	) => Promise<string>;
	fetchScriptBlobUrl: (
		url: string,
		isModule?: boolean,
		signal?: AbortSignal,
	) => Promise<string>;
	fetchStylesheet: (url: string, signal?: AbortSignal) => Promise<string>;
	fetchBlobUrl: (url: string, signal?: AbortSignal) => Promise<string>;
	rewriteScript: (code: string, url: string, isModule?: boolean) => string;
	rewriteCss: (css: string, baseUrl: string) => string;
	rewriteCssWithPending: (
		css: string,
		baseUrl: string,
	) => { css: string; missing: string[] };
	rewriteInlineStyle: (
		val: string,
		baseUrl: string,
	) => { value: string; missing: string[] };
	rewriteHtmlFragment: (
		html: string,
		baseUrl: string,
		deferTrailingInline?: boolean,
		deferAllInline?: boolean,
	) => string;
	getCookie: (url: URL) => string;
	setCookie: (url: URL, value: string) => void;
	mountChild: (
		iframe: HTMLIFrameElement,
		url: string,
		topWin: Window,
		parentFrame: DirectFrameHandle,
		signal: AbortSignal,
	) => Promise<void>;
	mountSrcdocChild: (
		iframe: HTMLIFrameElement,
		html: string,
		baseUrl: URL,
		topWin: Window,
		parentFrame: DirectFrameHandle,
		signal: AbortSignal,
	) => Promise<void>;
	installBlankChild: (
		iframe: HTMLIFrameElement,
		parentUrl: URL,
		topWin: Window,
		parentFrame: DirectFrameHandle,
		signal: AbortSignal,
	) => void;
}

export interface DirectShimControl {
	writeInitial(html: string): void;
	hydrateInitial(): void;
}

function isDataAttr(lower: string): boolean {
	return (
		lower.length >= 5 &&
		lower.charCodeAt(0) === 100 &&
		lower.charCodeAt(1) === 97 &&
		lower.charCodeAt(2) === 116 &&
		lower.charCodeAt(3) === 97 &&
		lower.charCodeAt(4) === 45
	);
}

const textDecoder = new TextDecoder();
const STATE_KEY = Symbol.for('__d_st');
const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

const HYDRATE_SELECTOR =
	`script,link,iframe,` +
	`img[${ATTR_IMG_SRC}],img[${ATTR_SRCSET}],source[${ATTR_SRCSET}],` +
	`image[${ATTR_SVG_IMAGE}],feimage[${ATTR_SVG_IMAGE}],` +
	`video[${ATTR_POSTER}],video[${ATTR_MEDIA_SRC}],` +
	`audio[${ATTR_MEDIA_SRC}],source[${ATTR_MEDIA_SRC}]`;

function isAsciiDigits(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function headersFromInit(
	init: HeadersInit | undefined,
	WinHeaders: typeof Headers,
): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	if (!init) return out;
	if (init instanceof WinHeaders || init instanceof Headers) {
		init.forEach((v, k) => {
			out[k] = v;
		});
	} else if (Array.isArray(init)) {
		for (let i = 0; i < init.length; i++) {
			const pair = init[i]!;
			out[pair[0]] = pair[1];
		}
	} else {
		const rec = init as Record<string, string>;
		for (const k in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
			out[k] = rec[k]!;
		}
	}
	return out;
}

function camelToDataAttr(prop: string): string {
	let out = 'data-';
	let runStart = 0;
	const len = prop.length;
	for (let i = 0; i < len; i++) {
		const c = prop.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			if (i > runStart) out += prop.slice(runStart, i);
			out += '-' + String.fromCharCode(c + 32);
			runStart = i + 1;
		}
	}
	return runStart < len ? out + prop.slice(runStart) : out;
}

function dataAttrToCamel(attr: string): string {
	const raw = attr.slice(5);
	const firstDash = raw.indexOf('-');
	if (firstDash === -1) return raw;
	let out = '';
	let runStart = 0;
	const len = raw.length;
	for (let i = firstDash; i < len; i++) {
		if (raw.charCodeAt(i) === 45 && i + 1 < len) {
			const next = raw.charCodeAt(i + 1);
			if (next >= 97 && next <= 122) {
				if (i > runStart) out += raw.slice(runStart, i);
				out += String.fromCharCode(next - 32);
				runStart = i + 2;
				i++;
			}
		}
	}
	return runStart < len ? out + raw.slice(runStart) : out;
}

const SCRIPT_OPEN_RE = /<script/gi;
const SCRIPT_CLOSE_RE = /<\/script\s*>/i;
const STYLE_OPEN_RE = /<style/gi;
const STYLE_CLOSE_RE = /<\/style\s*>/i;

function lastMatchIndex(re: RegExp, buf: string): number {
	re.lastIndex = 0;
	let last = -1;
	let match: RegExpExecArray | null;
	while ((match = re.exec(buf)) !== null) {
		last = match.index;
	}
	return last;
}

function splitIncompleteWrite(buf: string): [ready: string, hold: string] {
	if (!buf.includes('<')) return [buf, ''];
	const lastScriptOpen = lastMatchIndex(SCRIPT_OPEN_RE, buf);
	if (lastScriptOpen >= 0 && !SCRIPT_CLOSE_RE.test(buf.slice(lastScriptOpen))) {
		return [buf.slice(0, lastScriptOpen), buf.slice(lastScriptOpen)];
	}
	const lastStyleOpen = lastMatchIndex(STYLE_OPEN_RE, buf);
	if (lastStyleOpen >= 0 && !STYLE_CLOSE_RE.test(buf.slice(lastStyleOpen))) {
		return [buf.slice(0, lastStyleOpen), buf.slice(lastStyleOpen)];
	}
	const lastLt = buf.lastIndexOf('<');
	if (lastLt >= 0 && buf.indexOf('>', lastLt) < 0) {
		return [buf.slice(0, lastLt), buf.slice(lastLt)];
	}
	return [buf, ''];
}

const STYLESHEET_RE = /\bstylesheet\b/i;

function isStylesheetRel(rel: string | null): boolean {
	if (!rel || rel.length < 10) return false;
	if (rel === 'stylesheet') return true;
	return STYLESHEET_RE.test(rel);
}

interface MutableWinState {
	virtualUrl: URL;
	topWin: Window;
	frame: DirectFrameHandle;
	signal: AbortSignal;
	referrer: string;
	writeBuf: string;
	scriptQueue: Promise<void>;
	pendingSyncScripts: number;
	attachClick: () => void;
	writeInitial: (html: string) => void;
	hydrateInitial: () => void;
}

function isAboutBlank(trimmed: string): boolean {
	return (
		trimmed.length === 11 &&
		trimmed.charCodeAt(5) === 58 &&
		(trimmed.charCodeAt(0) | 32) === 97 &&
		(trimmed.charCodeAt(1) | 32) === 98 &&
		(trimmed.charCodeAt(2) | 32) === 111 &&
		(trimmed.charCodeAt(3) | 32) === 117 &&
		(trimmed.charCodeAt(4) | 32) === 116 &&
		(trimmed.charCodeAt(6) | 32) === 98 &&
		(trimmed.charCodeAt(7) | 32) === 108 &&
		(trimmed.charCodeAt(8) | 32) === 97 &&
		(trimmed.charCodeAt(9) | 32) === 110 &&
		(trimmed.charCodeAt(10) | 32) === 107
	);
}

function isJavascriptScheme(s: string): boolean {
	return (
		s.length >= 11 &&
		s.charCodeAt(10) === 58 &&
		(s.charCodeAt(0) | 32) === 106 &&
		(s.charCodeAt(1) | 32) === 97 &&
		(s.charCodeAt(2) | 32) === 118 &&
		(s.charCodeAt(3) | 32) === 97 &&
		(s.charCodeAt(4) | 32) === 115 &&
		(s.charCodeAt(5) | 32) === 99 &&
		(s.charCodeAt(6) | 32) === 114 &&
		(s.charCodeAt(7) | 32) === 105 &&
		(s.charCodeAt(8) | 32) === 112 &&
		(s.charCodeAt(9) | 32) === 116
	);
}

function isBlockedHttpEquiv(raw: string): boolean {
	const len = raw.length;
	if (len < 7) return false;
	if (
		raw === 'refresh' ||
		raw === 'content-security-policy' ||
		raw === 'content-security-policy-report-only'
	) {
		return true;
	}
	let start = 0;
	let end = len;
	while (start < end) {
		const c = raw.charCodeAt(start);
		if (c === 32 || (c >= 9 && c <= 13)) start++;
		else break;
	}
	while (end > start) {
		const c = raw.charCodeAt(end - 1);
		if (c === 32 || (c >= 9 && c <= 13)) end--;
		else break;
	}
	if (
		(start < end && raw.charCodeAt(start) > 127) ||
		(end > start && raw.charCodeAt(end - 1) > 127)
	) {
		const eq = raw.trim().toLowerCase();
		return (
			eq === 'refresh' ||
			eq === 'content-security-policy' ||
			eq === 'content-security-policy-report-only'
		);
	}
	const tLen = end - start;
	if (tLen !== 7 && tLen !== 23 && tLen !== 35) return false;
	const eq = (
		start === 0 && end === len ? raw : raw.slice(start, end)
	).toLowerCase();
	return (
		eq === 'refresh' ||
		eq === 'content-security-policy' ||
		eq === 'content-security-policy-report-only'
	);
}

export function installDirectShim(
	win: Window & typeof globalThis & Record<string | symbol, unknown>,
	virtualUrl: URL,
	topWin: Window,
	host: DirectHostBridge,
	frame: DirectFrameHandle,
	signal: AbortSignal,
	referrer = '',
): DirectShimControl {
	const existing = win[STATE_KEY] as MutableWinState | undefined;
	if (existing) {
		existing.virtualUrl = virtualUrl;
		existing.topWin = topWin;
		existing.frame = frame;
		existing.signal = signal;
		existing.referrer = referrer;
		existing.writeBuf = '';
		existing.scriptQueue = Promise.resolve();
		existing.pendingSyncScripts = 0;
		host.windowOrigins.set(win, virtualUrl.origin);
		existing.attachClick();
		if (host.onFrameInit) {
			try {
				host.onFrameInit(win, {
					url: virtualUrl.href,
					isTop: win === topWin,
					frame,
				});
			} catch (err) {
				host.onError?.({ url: virtualUrl.href, stage: 'mount', error: err });
			}
		}
		return {
			writeInitial: existing.writeInitial,
			hydrateInitial: existing.hydrateInitial,
		};
	}

	const nativeFetch = win.fetch.bind(win);
	const doc = win.document;
	const rawEval = win.eval;
	const elProto = win.Element.prototype;
	const docProto = win.Document.prototype;
	const fragProto = win.DocumentFragment.prototype;
	const shadowProto = win.ShadowRoot?.prototype;
	const nodeProto = win.Node.prototype;
	const charDataProto = win.CharacterData.prototype;
	const nativeSetAttr = elProto.setAttribute;
	const nativeSetAttrNS = elProto.setAttributeNS;
	const nativeGetAttr = elProto.getAttribute;
	const nativeGetAttrNS = elProto.getAttributeNS;
	const nativeHasAttr = elProto.hasAttribute;
	const nativeHasAttrNS = elProto.hasAttributeNS;
	const nativeRemoveAttr = elProto.removeAttribute;
	const nativeRemoveAttrNS = elProto.removeAttributeNS;
	const nativeGetAttrNames = elProto.getAttributeNames;
	const nativeAppendChild = nodeProto.appendChild;
	const nativeInsertBefore = nodeProto.insertBefore;
	const nativeReplaceChild = nodeProto.replaceChild;
	const nativeQSA = elProto.querySelectorAll;
	const nativeDocQSA = docProto.querySelectorAll;
	const nativeFragQSA = fragProto.querySelectorAll;
	const nativeWrite = docProto.write;
	const nativeWriteln = docProto.writeln;
	const nativeOpen = docProto.open;
	const nativeClose = docProto.close;
	const nativeDataDesc = Reflect.getOwnPropertyDescriptor(
		charDataProto,
		'data',
	);
	const nativeNodeValueDesc = Reflect.getOwnPropertyDescriptor(
		nodeProto,
		'nodeValue',
	);
	const nativeTextContentDesc = Reflect.getOwnPropertyDescriptor(
		nodeProto,
		'textContent',
	);
	const key = host.obfuscateKey;

	const state: MutableWinState = {
		virtualUrl,
		topWin,
		frame,
		signal,
		referrer,
		writeBuf: '',
		scriptQueue: Promise.resolve(),
		pendingSyncScripts: 0,
		attachClick: () => {},
		writeInitial: (html: string) => {
			Reflect.apply(nativeWrite, win.document, [html]);
		},
		hydrateInitial: () => {},
	};
	win[STATE_KEY] = state;

	host.windowOrigins.set(win, state.virtualUrl.origin);

	// Virtualize configurable `window.parent` so top direct frames see
	// `window.parent === window` instead of leaking the host page.
	const parentDesc =
		Reflect.getOwnPropertyDescriptor(win, 'parent') ??
		(win.Window?.prototype
			? Reflect.getOwnPropertyDescriptor(win.Window.prototype, 'parent')
			: undefined);
	if (parentDesc?.get && parentDesc.configurable !== false) {
		const nativeParentGet = parentDesc.get;
		try {
			Reflect.defineProperty(win, 'parent', {
				configurable: true,
				enumerable: true,
				get() {
					return win === state.topWin
						? state.topWin
						: Reflect.apply(nativeParentGet, win, []);
				},
			});
		} catch {
			// ignore if non-configurable
		}
	}

	// --- MessageEvent.prototype.origin virtualization ---
	const msgOriginDesc = Reflect.getOwnPropertyDescriptor(
		win.MessageEvent.prototype,
		'origin',
	);
	if (msgOriginDesc?.get) {
		const nativeOriginGet = msgOriginDesc.get;
		Reflect.defineProperty(win.MessageEvent.prototype, 'origin', {
			...msgOriginDesc,
			get() {
				const src = (this as MessageEvent).source as Window | null;
				if (src) {
					const vOrigin = host.windowOrigins.get(src);
					if (vOrigin !== undefined) return vOrigin;
				}
				return Reflect.apply(nativeOriginGet, this, []);
			},
		});
	}

	// Virtualize window.frameElement so top direct frames cannot walk up into
	// the host page's DOM. Capture the real frameElement first for our own use.
	const frameElSelf = win.frameElement as HTMLIFrameElement | null;
	if (frameElSelf) {
		const feDesc =
			Reflect.getOwnPropertyDescriptor(win, 'frameElement') ??
			(win.Window?.prototype
				? Reflect.getOwnPropertyDescriptor(win.Window.prototype, 'frameElement')
				: undefined);
		if (feDesc?.get && feDesc.configurable !== false) {
			const nativeFeGet = feDesc.get;
			try {
				Reflect.defineProperty(win, 'frameElement', {
					configurable: true,
					enumerable: true,
					get() {
						return win === state.topWin
							? null
							: Reflect.apply(nativeFeGet, win, []);
					},
				});
			} catch {
				// ignore if non-configurable
			}
		}
		const winNameDesc =
			Reflect.getOwnPropertyDescriptor(win, 'name') ??
			(win.Window?.prototype
				? Reflect.getOwnPropertyDescriptor(win.Window.prototype, 'name')
				: undefined);
		if (winNameDesc?.configurable !== false) {
			try {
				Reflect.defineProperty(win, 'name', {
					configurable: true,
					enumerable: true,
					get() {
						const stored = host.rawIframeNames.get(frameElSelf);
						if (stored !== undefined) return stored;
						const raw = winNameDesc?.get
							? String(Reflect.apply(winNameDesc.get, win, []))
							: '';
						return key && raw ? deobfuscateId(raw, key) : raw;
					},
					set(v: string) {
						const str = String(v ?? '');
						host.rawIframeNames.set(frameElSelf, str);
						if (winNameDesc?.set) {
							Reflect.apply(winNameDesc.set, win, [
								key
									? isSafeFramePayload(str)
										? shortSafeFrameToken(str, key)
										: obfuscateId(str, key)
									: str,
							]);
						}
					},
				});
			} catch {
				// ignore if non-configurable
			}
		}
	}

	const resolveUrl = (raw: string): string => {
		try {
			return new URL(raw, state.virtualUrl.href).href;
		} catch {
			return raw;
		}
	};

	const navigate = (raw: string, replace = false) => {
		if (state.signal.aborted) return;
		const target = resolveUrl(raw);
		try {
			const next = new URL(target);
			if (
				next.origin === state.virtualUrl.origin &&
				next.pathname === state.virtualUrl.pathname &&
				next.search === state.virtualUrl.search &&
				next.hash !== state.virtualUrl.hash
			) {
				state.virtualUrl.hash = next.hash;
				win.dispatchEvent(new win.HashChangeEvent('hashchange'));
				return;
			}
		} catch {
			// fall through
		}
		if (host.onNavigate && host.onNavigate(target, state.frame) === false) {
			return;
		}
		const frameEl = win.frameElement as HTMLIFrameElement | null;
		if (frameEl) {
			void host.mountChild(
				frameEl,
				target,
				state.topWin,
				state.frame,
				state.signal,
			);
		} else if (!replace) {
			state.virtualUrl.href = target;
		}
	};

	const accessCtx = {
		win,
		get virtualUrl() {
			return state.virtualUrl;
		},
		get topWin() {
			return state.topWin;
		},
		rawEval,
		rewriteScript: host.rewriteScript,
		navigate,
		importDynamic: async (base: string, specifier: string) => {
			const resolved = new URL(specifier, base).href;
			const blobUrl = await host.fetchScriptBlobUrl(
				resolved,
				true,
				state.signal,
			);
			return Reflect.apply(rawEval, win, [
				`import(${JSON.stringify(blobUrl)})`,
			]) as Promise<unknown>;
		},
		apiName: host.apiName,
		windowLocations: host.windowLocations,
		windowEvals: host.windowEvals,
		resolveFrameName: (targetWin: Window, name: string) => {
			if (!key) return undefined;
			const obf = obfuscateId(name, key);
			const hit = (targetWin as unknown as Record<string, unknown>)[obf];
			if (hit && typeof hit === 'object') return hit as Window;
			return undefined;
		},
		ensureChildWinShimmed: (childWin: Window) => {
			try {
				const fe = childWin.frameElement as HTMLIFrameElement | null;
				if (fe && fe.isConnected) {
					host.installBlankChild(
						fe,
						state.virtualUrl,
						state.topWin,
						state.frame,
						state.signal,
					);
				}
			} catch {
				// cross-origin
			}
		},
	};

	const vLoc = createVirtualLocation(accessCtx);
	host.windowLocations.set(win, vLoc);
	const accessApi = createDirectAccess(accessCtx, vLoc);

	Reflect.defineProperty(win, host.apiName, {
		value: accessApi,
		configurable: true,
		enumerable: false,
		writable: false,
	});

	// --- Function constructor interception ---
	const NativeFunction = win.Function;
	const WrappedFunction = new Proxy(NativeFunction, {
		apply(target, thisArg, args: string[]) {
			if (args.length > 0) {
				const copy = args.slice();
				const body = String(copy[copy.length - 1] ?? '');
				copy[copy.length - 1] = host.rewriteScript(
					body,
					state.virtualUrl.href,
					false,
				);
				return Reflect.apply(target, thisArg, copy);
			}
			return Reflect.apply(target, thisArg, args);
		},
		construct(target, args: string[], newTarget) {
			if (args.length > 0) {
				const copy = args.slice();
				const body = String(copy[copy.length - 1] ?? '');
				copy[copy.length - 1] = host.rewriteScript(
					body,
					state.virtualUrl.href,
					false,
				);
				return Reflect.construct(target, copy, newTarget);
			}
			return Reflect.construct(target, args, newTarget);
		},
	});
	win.Function = WrappedFunction;

	// --- setTimeout / setInterval string-eval rewriting ---
	for (const timerName of ['setTimeout', 'setInterval'] as const) {
		const nativeTimer = win[timerName] as (...a: unknown[]) => number;
		if (typeof nativeTimer === 'function') {
			(win as Record<string, unknown>)[timerName] = function (
				handler: unknown,
				...rest: unknown[]
			) {
				if (
					typeof handler !== 'function' &&
					handler !== null &&
					handler !== undefined
				) {
					const rewritten = host.rewriteScript(
						String(handler),
						state.virtualUrl.href,
						false,
					);
					return Reflect.apply(nativeTimer, win, [rewritten, ...rest]);
				}
				return Reflect.apply(nativeTimer, win, [handler, ...rest]);
			};
		}
	}

	if (host.frameBridge && host.onFrameMessage) {
		const notify = host.onFrameMessage;
		Reflect.defineProperty(win, host.frameBridge, {
			value: (payload: unknown) => notify(payload, state.frame),
			configurable: true,
			enumerable: false,
			writable: false,
		});
	}

	// --- window.open interception ---
	win.open = ((
		url?: string | URL,
		target?: string,
		features?: string,
	): Window | null => {
		const raw = url !== undefined ? String(url) : '';
		if (raw && isExternalUrl(raw)) {
			const resolved = resolveUrl(raw);
			if (host.onOpen) {
				host.onOpen(resolved, target, features);
			} else if (host.onNavigate) {
				host.onNavigate(resolved, state.frame);
			}
		}
		return null;
	}) as typeof window.open;

	// --- <a href> click interception (including javascript: hrefs) ---
	const startsWithJavascriptScheme = (s: string): boolean =>
		s.length >= 11 &&
		(s.charCodeAt(0) | 32) === 106 &&
		(s.charCodeAt(1) | 32) === 97 &&
		(s.charCodeAt(2) | 32) === 118 &&
		(s.charCodeAt(3) | 32) === 97 &&
		(s.charCodeAt(4) | 32) === 115 &&
		(s.charCodeAt(5) | 32) === 99 &&
		(s.charCodeAt(6) | 32) === 114 &&
		(s.charCodeAt(7) | 32) === 105 &&
		(s.charCodeAt(8) | 32) === 112 &&
		(s.charCodeAt(9) | 32) === 116 &&
		s.charCodeAt(10) === 58;
	const onClick = (ev: Event) => {
		if (ev.defaultPrevented) return;
		let cur = ev.target as Element | null;
		while (
			cur &&
			cur.tagName !== 'A' &&
			cur.tagName !== 'a' &&
			cur.tagName !== 'AREA'
		)
			cur = cur.parentElement;
		if (!cur) return;
		const rawHref = Reflect.apply(nativeGetAttr, cur, ['href']) as
			string | null;
		if (!rawHref) return;
		const trimmed = rawHref.trim();
		if (startsWithJavascriptScheme(trimmed)) {
			ev.preventDefault();
			const expr = trimmed.slice('javascript:'.length).trim();
			if (expr) {
				try {
					Reflect.apply(rawEval, win, [
						host.rewriteScript(expr, state.virtualUrl.href, false),
					]);
				} catch (err) {
					host.onError?.({
						url: state.virtualUrl.href,
						stage: 'script',
						error: err,
					});
				}
			}
			return;
		}
		if (!isExternalUrl(rawHref)) return;
		const resolved = resolveUrl(rawHref);
		const rawTarget =
			(Reflect.apply(nativeGetAttr, cur, ['target']) as string | null) || '';
		const target =
			!rawTarget ||
			rawTarget === '_self' ||
			rawTarget === '_blank' ||
			rawTarget === '_top' ||
			rawTarget === '_parent'
				? rawTarget
				: rawTarget.toLowerCase();
		ev.preventDefault();
		if (
			target === '_blank' ||
			target === '_top' ||
			target === '_parent' ||
			win !== state.topWin
		) {
			if (host.onOpen) {
				host.onOpen(resolved, target || '_blank');
			} else {
				navigate(resolved);
			}
		} else {
			navigate(resolved);
		}
	};
	let onCaptureLoad: ((ev: Event) => void) | null = null;
	state.attachClick = () => {
		doc.removeEventListener('click', onClick, false);
		doc.addEventListener('click', onClick, false);
		if (onCaptureLoad) {
			doc.removeEventListener('load', onCaptureLoad, true);
			doc.addEventListener('load', onCaptureLoad, true);
		}
	};
	state.attachClick();

	// --- Virtual document metadata & in-memory cookies ---
	const defineDocGetter = (
		prop: string,
		get: () => string,
		set?: (v: string) => void,
	) => {
		try {
			const desc: PropertyDescriptor = {
				configurable: true,
				enumerable: true,
				get,
			};
			if (set) desc.set = set;
			Reflect.defineProperty(doc, prop, desc);
		} catch {
			// non-configurable in some engines
		}
	};

	defineDocGetter('URL', () => state.virtualUrl.href);
	defineDocGetter('documentURI', () => state.virtualUrl.href);
	defineDocGetter(
		'domain',
		() => state.virtualUrl.hostname,
		() => {},
	);
	defineDocGetter('referrer', () => state.referrer);
	defineDocGetter(
		'cookie',
		() => host.getCookie(state.virtualUrl),
		(v: string) => host.setCookie(state.virtualUrl, String(v)),
	);

	// --- document.currentScript support for eval-executed classic scripts ---
	let activeScript: HTMLScriptElement | null = null;
	const nativeCurrentScriptDesc = Reflect.getOwnPropertyDescriptor(
		docProto,
		'currentScript',
	);
	try {
		Reflect.defineProperty(doc, 'currentScript', {
			configurable: true,
			enumerable: true,
			get() {
				if (activeScript !== null) return activeScript;
				return nativeCurrentScriptDesc?.get
					? Reflect.apply(nativeCurrentScriptDesc.get, doc, [])
					: null;
			},
		});
	} catch {
		// ignore
	}

	const evalClassicScript = (
		scriptEl: HTMLScriptElement,
		code: string,
		resolvedUrl: string,
	) => {
		if (state.signal.aborted) return;
		const prev = activeScript;
		activeScript = scriptEl;
		try {
			Reflect.apply(rawEval, win, [code]);
		} catch (err) {
			host.onError?.({ url: resolvedUrl, stage: 'script', error: err });
		} finally {
			activeScript = prev;
		}
		try {
			scriptEl.dispatchEvent(new win.Event('load'));
		} catch {
			// ignore
		}
	};

	// --- fetch() over transport ---
	win.fetch = (async (
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> => {
		const isUrlObj = input instanceof win.URL || input instanceof URL;
		const isReqObj =
			typeof input === 'object' &&
			input !== null &&
			!isUrlObj &&
			'url' in input;
		const rawUrl =
			typeof input === 'string'
				? input
				: isUrlObj
					? (input as URL).href
					: (input as Request).url;
		if (!isExternalUrl(rawUrl)) {
			return nativeFetch(input, init);
		}
		const resolved = resolveUrl(rawUrl);
		const method =
			init?.method ?? (isReqObj ? (input as Request).method : 'GET');
		const headers = headersFromInit(
			init?.headers ?? (isReqObj ? (input as Request).headers : undefined),
			win.Headers,
		);
		let body: BodyInit | null = init?.body ?? null;
		if (body === null && isReqObj && method !== 'GET' && method !== 'HEAD') {
			try {
				const buf = await (input as Request).clone().arrayBuffer();
				if (buf.byteLength > 0) body = buf;
			} catch {
				// no readable body
			}
		}
		const res = await host.fetchRaw(resolved, {
			method,
			headers,
			body,
			referrer: state.virtualUrl.href,
			origin: state.virtualUrl.origin,
			signal: init?.signal ?? state.signal,
		});
		const respHeaders = new win.Headers();
		const rawHeaders = res.headers;
		for (const hk in rawHeaders) {
			if (!Object.prototype.hasOwnProperty.call(rawHeaders, hk)) continue;
			try {
				respHeaders.append(hk, rawHeaders[hk]!);
			} catch {
				// skip invalid/non-ISO-8859-1 header values
			}
		}
		const bodyVal =
			res.status === 204 || res.status === 304 || res.status === 205
				? null
				: (res.bytes as BodyInit);
		const response = new win.Response(bodyVal, {
			status: res.status || 200,
			statusText: res.statusText || 'OK',
			headers: respHeaders,
		});
		try {
			Reflect.defineProperty(response, 'url', {
				value: res.url || resolved,
				configurable: true,
			});
		} catch {
			// ignore
		}
		return response;
	}) as typeof fetch;

	// --- navigator.sendBeacon() ---
	if (win.navigator) {
		try {
			Reflect.defineProperty(win.navigator, 'sendBeacon', {
				configurable: true,
				writable: true,
				value: (url: string | URL, data?: BodyInit | null) => {
					const resolved = resolveUrl(String(url));
					void host
						.fetchRaw(resolved, {
							method: 'POST',
							body: data ?? null,
							referrer: state.virtualUrl.href,
							origin: state.virtualUrl.origin,
						})
						.catch(() => {});
					return true;
				},
			});
		} catch {
			// ignore
		}
	}

	// --- XMLHttpRequest over transport ---
	class DirectXHR extends win.EventTarget {
		static readonly UNSENT = 0;
		static readonly OPENED = 1;
		static readonly HEADERS_RECEIVED = 2;
		static readonly LOADING = 3;
		static readonly DONE = 4;
		readonly UNSENT = 0;
		readonly OPENED = 1;
		readonly HEADERS_RECEIVED = 2;
		readonly LOADING = 3;
		readonly DONE = 4;

		readyState = 0;
		status = 0;
		statusText = '';
		responseType: XMLHttpRequestResponseType = '';
		response: unknown = '';
		responseText = '';
		responseXML: Document | null = null;
		responseURL = '';
		timeout = 0;
		withCredentials = false;
		readonly upload = new win.EventTarget();
		onreadystatechange: ((ev: Event) => void) | null = null;
		onloadstart: ((ev: Event) => void) | null = null;
		onprogress: ((ev: Event) => void) | null = null;
		onload: ((ev: Event) => void) | null = null;
		onloadend: ((ev: Event) => void) | null = null;
		onerror: ((ev: Event) => void) | null = null;
		onabort: ((ev: Event) => void) | null = null;
		ontimeout: ((ev: Event) => void) | null = null;

		private method = 'GET';
		private reqUrl = '';
		private reqHeaders: Record<string, string> = Object.create(null);
		private respHeaders: Record<string, string> = Object.create(null);
		private aborted = false;
		private timer: ReturnType<typeof setTimeout> | null = null;

		open(method: string, url: string | URL): void {
			this.method =
				method === 'GET' ||
				method === 'POST' ||
				method === 'HEAD' ||
				method === 'PUT' ||
				method === 'DELETE' ||
				method === 'OPTIONS' ||
				method === 'PATCH'
					? method
					: method.toUpperCase();
			this.reqUrl = resolveUrl(String(url));
			this.reqHeaders = Object.create(null);
			this.aborted = false;
			this.responseXML = null;
			this.setState(1);
		}

		setRequestHeader(name: string, value: string): void {
			const rawName = String(name);
			const headers = this.reqHeaders;
			if (Object.prototype.hasOwnProperty.call(headers, rawName)) {
				headers[rawName] = `${headers[rawName]}, ${value}`;
				return;
			}
			const nameLen = rawName.length;
			const c0 = rawName.charCodeAt(0) | 32;
			let lower: string | undefined;
			let existingKey: string | undefined;
			for (const k in headers) {
				if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
				if (k.length !== nameLen || (k.charCodeAt(0) | 32) !== c0) continue;
				if (lower === undefined) lower = rawName.toLowerCase();
				if (k === lower || k.toLowerCase() === lower) {
					existingKey = k;
					break;
				}
			}
			if (existingKey !== undefined) {
				headers[existingKey] = `${headers[existingKey]}, ${value}`;
			} else {
				headers[rawName] = value;
			}
		}

		getResponseHeader(name: string): string | null {
			return this.respHeaders[name.toLowerCase()] ?? null;
		}

		getAllResponseHeaders(): string {
			let out = '';
			for (const k in this.respHeaders) {
				if (!Object.prototype.hasOwnProperty.call(this.respHeaders, k)) {
					continue;
				}
				out += `${k}: ${this.respHeaders[k]}\r\n`;
			}
			return out;
		}

		overrideMimeType(): void {}

		abort(): void {
			const wasActive = this.readyState !== 0 && this.readyState !== 4;
			this.clearTimer();
			this.aborted = true;
			this.readyState = 0;
			if (wasActive) {
				this.fire('abort');
				this.fire('loadend');
			}
		}

		private clearTimer(): void {
			if (this.timer !== null) {
				clearTimeout(this.timer);
				this.timer = null;
			}
		}

		send(body?: Document | XMLHttpRequestBodyInit | null): void {
			if (state.signal.aborted) return;
			const isDoc =
				body instanceof win.Document ||
				(typeof Document !== 'undefined' && body instanceof Document);
			const payload = isDoc
				? ((body as Document).documentElement?.outerHTML ?? '')
				: ((body as BodyInit | null | undefined) ?? null);

			this.fire('loadstart');
			if (Number.isFinite(this.timeout) && this.timeout > 0) {
				this.timer = setTimeout(
					() => {
						if (this.aborted || this.readyState === 4) return;
						this.aborted = true;
						this.status = 0;
						this.setState(4);
						this.fire('timeout');
						this.fire('loadend');
					},
					Math.min(this.timeout, 0x7fffffff),
				);
			}

			const reqPromise: Promise<{
				status: number;
				statusText: string;
				url: string;
				headers: Record<string, string>;
				contentType: string;
				bytes: Uint8Array;
			}> = !isExternalUrl(this.reqUrl)
				? nativeFetch(this.reqUrl, {
						method: this.method,
						headers: this.reqHeaders,
						body:
							this.method !== 'GET' && this.method !== 'HEAD'
								? payload
								: undefined,
						signal: state.signal,
					}).then(async (r) => {
						const buf = new Uint8Array(await r.arrayBuffer());
						const hdrs: Record<string, string> = Object.create(null);
						r.headers.forEach((v, k) => {
							hdrs[k.toLowerCase()] = v;
						});
						return {
							status: r.status,
							statusText: r.statusText,
							url: r.url || this.reqUrl,
							headers: hdrs,
							contentType: hdrs['content-type'] ?? '',
							bytes: buf,
						};
					})
				: host.fetchRaw(this.reqUrl, {
						method: this.method,
						headers: this.reqHeaders,
						body: payload,
						referrer: state.virtualUrl.href,
						origin: state.virtualUrl.origin,
						signal: state.signal,
					});

			void reqPromise
				.then((res) => {
					this.clearTimer();
					if (this.aborted || state.signal.aborted) return;
					this.status = res.status;
					this.statusText = res.statusText;
					this.responseURL = res.url;
					this.respHeaders = res.headers;
					this.setState(2);
					this.setState(3);
					if (this.responseType === 'arraybuffer') {
						this.response = res.bytes.slice().buffer;
					} else if (this.responseType === 'blob') {
						this.response = new win.Blob([res.bytes as BlobPart], {
							type: res.contentType,
						});
					} else if (this.responseType === 'json') {
						try {
							this.response = JSON.parse(textDecoder.decode(res.bytes));
						} catch {
							this.response = null;
						}
					} else if (this.responseType === 'document') {
						const text = textDecoder.decode(res.bytes);
						try {
							const mime = res.contentType.includes('xml')
								? 'application/xml'
								: 'text/html';
							const parsed = new win.DOMParser().parseFromString(text, mime);
							this.responseXML = parsed;
							this.response = parsed;
						} catch {
							this.responseXML = null;
							this.response = null;
						}
					} else {
						const text = textDecoder.decode(res.bytes);
						this.responseText = text;
						this.response = text;
						if (
							res.contentType.includes('xml') ||
							text.trimStart().startsWith('<?xml')
						) {
							try {
								this.responseXML = new win.DOMParser().parseFromString(
									text,
									'application/xml',
								);
							} catch {
								this.responseXML = null;
							}
						}
					}
					this.setState(4);
					this.fire('progress');
					this.fire('load');
					this.fire('loadend');
				})
				.catch(() => {
					this.clearTimer();
					if (this.aborted || state.signal.aborted) return;
					this.status = 0;
					this.setState(4);
					this.fire('error');
					this.fire('loadend');
				});
		}

		private setState(s: number) {
			this.readyState = s;
			this.fire('readystatechange');
		}

		private fire(type: string) {
			const ev = new win.Event(type);
			const handler = (this as Record<string, unknown>)[`on${type}`];
			if (typeof handler === 'function') {
				try {
					handler.call(this, ev);
				} catch {
					// isolate
				}
			}
			this.dispatchEvent(ev);
		}
	}
	win.XMLHttpRequest = DirectXHR as unknown as typeof XMLHttpRequest;

	// --- FontFace over transport ---
	const NativeFontFace = win.FontFace;
	if (typeof NativeFontFace === 'function') {
		const RE_FF_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/i;
		win.FontFace = new Proxy(NativeFontFace, {
			construct(target, args: unknown[], newTarget) {
				const family = args[0] as string;
				const source = args[1];
				const descriptors = args[2] as FontFaceDescriptors | undefined;
				if (typeof source === 'string') {
					const m = RE_FF_URL.exec(source);
					const rawUrl = m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
					if (rawUrl && isExternalUrl(rawUrl)) {
						const resolved = resolveUrl(rawUrl);
						const face = Reflect.construct(
							target,
							[family, 'local("")', descriptors],
							newTarget,
						) as FontFace;
						face.loaded?.catch?.(() => {});
						const loadOverTransport = async (): Promise<FontFace> => {
							const res = await host.fetchRaw(resolved, {
								method: 'GET',
								referrer: state.virtualUrl.href,
								signal: state.signal,
							});
							const real = new NativeFontFace(
								family,
								res.bytes.slice().buffer,
								descriptors,
							);
							await real.load();
							try {
								doc.fonts.add(real);
							} catch {
								// ignore
							}
							return real;
						};
						Reflect.defineProperty(face, 'load', {
							configurable: true,
							value: loadOverTransport,
						});
						return face;
					}
				}
				return Reflect.construct(target, args, newTarget);
			},
		});
	}

	// --- Helper: async CSS blob patching when uncached url(...) appears in <style> ---
	const patchStyleAsync = (
		rawCss: string,
		missing: string[],
		apply: (updated: string) => void,
	) => {
		if (!missing.length || state.signal.aborted) return;
		void Promise.all(
			missing.map((u) => host.fetchBlobUrl(u, state.signal).catch(() => '')),
		).then(() => {
			if (state.signal.aborted) return;
			const updated = host.rewriteCss(rawCss, state.virtualUrl.href);
			apply(updated);
		});
	};

	const rewriteStyleCss = (
		rawCss: string,
		targetEl?: HTMLStyleElement,
	): string => {
		const { css, missing } = host.rewriteCssWithPending(
			rawCss,
			state.virtualUrl.href,
		);
		if (missing.length && targetEl) {
			patchStyleAsync(rawCss, missing, (updated) => {
				if (nativeTextContentDesc?.set) {
					Reflect.apply(nativeTextContentDesc.set, targetEl, [updated]);
				}
			});
		}
		return css;
	};

	// --- CSSOM hooks (CSSStyleSheet, CSSGroupingRule, CSSStyleRule, CSSRule) ---
	const sheetProto = win.CSSStyleSheet?.prototype;
	if (sheetProto) {
		const nativeInsertRule = sheetProto.insertRule;
		if (nativeInsertRule) {
			sheetProto.insertRule = function (rule: string, index?: number) {
				const raw = String(rule);
				const { css } = host.rewriteCssWithPending(raw, state.virtualUrl.href);
				if (!css.trim()) return index ?? 0;
				return Reflect.apply(nativeInsertRule, this, [css, index]) as number;
			};
		}
		const nativeAddRule = (
			sheetProto as unknown as {
				addRule?: (s?: string, st?: string, idx?: number) => number;
			}
		).addRule;
		if (nativeAddRule) {
			(
				sheetProto as unknown as {
					addRule?: (s?: string, st?: string, idx?: number) => number;
				}
			).addRule = function (selector = '', style = '', index?: number) {
				const obfSel = key
					? obfuscateSelector(String(selector), key, '')
					: selector;
				const { value: rwStyle } = host.rewriteInlineStyle(
					String(style),
					state.virtualUrl.href,
				);
				return Reflect.apply(nativeAddRule, this, [
					obfSel,
					rwStyle,
					index,
				]) as number;
			};
		}
		const nativeReplace = sheetProto.replace;
		if (nativeReplace) {
			sheetProto.replace = function (text: string) {
				const raw = String(text);
				const { css, missing } = host.rewriteCssWithPending(
					raw,
					state.virtualUrl.href,
				);
				if (missing.length && !state.signal.aborted) {
					return Promise.all(
						missing.map((u) =>
							host.fetchBlobUrl(u, state.signal).catch(() => ''),
						),
					).then(() => {
						const updated = state.signal.aborted
							? css
							: host.rewriteCss(raw, state.virtualUrl.href);
						return Reflect.apply(nativeReplace, this, [
							updated,
						]) as Promise<CSSStyleSheet>;
					});
				}
				return Reflect.apply(nativeReplace, this, [
					css,
				]) as Promise<CSSStyleSheet>;
			};
		}
		const nativeReplaceSync = sheetProto.replaceSync;
		if (nativeReplaceSync) {
			sheetProto.replaceSync = function (text: string) {
				const raw = String(text);
				const { css, missing } = host.rewriteCssWithPending(
					raw,
					state.virtualUrl.href,
				);
				Reflect.apply(nativeReplaceSync, this, [css]);
				if (missing.length) {
					patchStyleAsync(raw, missing, (updated) => {
						try {
							Reflect.apply(nativeReplaceSync, this, [updated]);
						} catch {
							// ignore
						}
					});
				}
			};
		}
	}

	const groupRuleProto = win.CSSGroupingRule?.prototype;
	if (groupRuleProto?.insertRule) {
		const nativeGroupInsert = groupRuleProto.insertRule;
		groupRuleProto.insertRule = function (rule: string, index?: number) {
			const { css } = host.rewriteCssWithPending(
				String(rule),
				state.virtualUrl.href,
			);
			if (!css.trim()) return index ?? 0;
			return Reflect.apply(nativeGroupInsert, this, [css, index]) as number;
		};
	}

	if (key) {
		const styleRuleProto = win.CSSStyleRule?.prototype;
		if (styleRuleProto) {
			const selDesc = Reflect.getOwnPropertyDescriptor(
				styleRuleProto,
				'selectorText',
			);
			if (selDesc?.get && selDesc.set) {
				Reflect.defineProperty(styleRuleProto, 'selectorText', {
					...selDesc,
					get() {
						const raw = String(Reflect.apply(selDesc.get!, this, []));
						return deobfuscateSelector(raw, key);
					},
					set(v: string) {
						Reflect.apply(selDesc.set!, this, [
							obfuscateSelector(String(v ?? ''), key, ''),
						]);
					},
				});
			}
		}
		const cssRuleProto = win.CSSRule?.prototype;
		if (cssRuleProto) {
			const cssTextDesc = Reflect.getOwnPropertyDescriptor(
				cssRuleProto,
				'cssText',
			);
			if (cssTextDesc?.get) {
				Reflect.defineProperty(cssRuleProto, 'cssText', {
					...cssTextDesc,
					get() {
						const raw = String(Reflect.apply(cssTextDesc.get!, this, []));
						return deobfuscateCSS(raw, key);
					},
				});
			}
		}
	}

	// --- Inline CSSStyleDeclaration (`el.style.backgroundImage`, `cssText`, `setProperty`) ---
	const styleDeclProto = win.CSSStyleDeclaration?.prototype;
	if (styleDeclProto) {
		const nativeSetProp = styleDeclProto.setProperty;
		if (nativeSetProp) {
			styleDeclProto.setProperty = function (
				prop: string,
				val: string | null,
				priority?: string,
			) {
				if (
					typeof val === 'string' &&
					(val.includes('url(') || val.includes('URL('))
				) {
					const { value, missing } = host.rewriteInlineStyle(
						val,
						state.virtualUrl.href,
					);
					Reflect.apply(nativeSetProp, this, [prop, value, priority]);
					if (missing.length) {
						void Promise.all(
							missing.map((u) =>
								host.fetchBlobUrl(u, state.signal).catch(() => ''),
							),
						).then(() => {
							if (state.signal.aborted) return;
							const { value: next } = host.rewriteInlineStyle(
								val,
								state.virtualUrl.href,
							);
							try {
								Reflect.apply(nativeSetProp, this, [prop, next, priority]);
							} catch {
								// ignore
							}
						});
					}
					return;
				}
				return Reflect.apply(nativeSetProp, this, [prop, val, priority]);
			};
		}
		const declCssTextDesc = Reflect.getOwnPropertyDescriptor(
			styleDeclProto,
			'cssText',
		);
		if (declCssTextDesc?.set) {
			const nativeCssTextSet = declCssTextDesc.set;
			Reflect.defineProperty(styleDeclProto, 'cssText', {
				...declCssTextDesc,
				set(v: string) {
					const raw = String(v ?? '');
					if (raw.includes('url(') || raw.includes('URL(')) {
						const { value, missing } = host.rewriteInlineStyle(
							raw,
							state.virtualUrl.href,
						);
						Reflect.apply(nativeCssTextSet, this, [value]);
						if (missing.length) {
							void Promise.all(
								missing.map((u) =>
									host.fetchBlobUrl(u, state.signal).catch(() => ''),
								),
							).then(() => {
								if (state.signal.aborted) return;
								const { value: next } = host.rewriteInlineStyle(
									raw,
									state.virtualUrl.href,
								);
								try {
									Reflect.apply(nativeCssTextSet, this, [next]);
								} catch {
									// ignore
								}
							});
						}
						return;
					}
					Reflect.apply(nativeCssTextSet, this, [raw]);
				},
			});
		}

		// Wrap `el.style` getter with a cached Proxy so Chrome per-instance
		// named setters (`el.style.backgroundImage = 'url(...)'`) are intercepted.
		const styleProxyCache = new WeakMap<
			CSSStyleDeclaration,
			CSSStyleDeclaration
		>();
		for (const proto of [
			win.HTMLElement?.prototype,
			win.SVGElement?.prototype,
		]) {
			if (!proto) continue;
			const stDesc = Reflect.getOwnPropertyDescriptor(proto, 'style');
			if (!stDesc?.get) continue;
			const nativeStyleGet = stDesc.get;
			Reflect.defineProperty(proto, 'style', {
				...stDesc,
				set(v: string) {
					(this as HTMLElement).style.cssText = String(v ?? '');
				},
				get() {
					const decl = Reflect.apply(
						nativeStyleGet,
						this,
						[],
					) as CSSStyleDeclaration;
					const cached = styleProxyCache.get(decl);
					if (cached) return cached;
					const proxy = new Proxy(decl, {
						get(t, p) {
							const v = Reflect.get(t, p, t);
							return typeof v === 'function' ? v.bind(t) : v;
						},
						set(t, p, v) {
							if (
								typeof p === 'string' &&
								typeof v === 'string' &&
								(v.includes('url(') || v.includes('URL('))
							) {
								const { value, missing } = host.rewriteInlineStyle(
									v,
									state.virtualUrl.href,
								);
								Reflect.set(t, p, value, t);
								if (missing.length) {
									void Promise.all(
										missing.map((u) =>
											host.fetchBlobUrl(u, state.signal).catch(() => ''),
										),
									).then(() => {
										if (state.signal.aborted) return;
										const { value: next } = host.rewriteInlineStyle(
											v,
											state.virtualUrl.href,
										);
										try {
											Reflect.set(t, p, next, t);
										} catch {
											// ignore
										}
									});
								}
								return true;
							}
							return Reflect.set(t, p, v, t);
						},
					});
					styleProxyCache.set(decl, proxy);
					return proxy;
				},
			});
		}
	}

	// --- Dynamic <script>, <img>, <video>/<audio>/<source>, <link>, <iframe> ---
	const pendingScriptSrc = new WeakMap<HTMLScriptElement, string>();
	const pendingLinkHref = new WeakMap<HTMLLinkElement, string>();
	const pendingFrameSrc = new WeakMap<HTMLIFrameElement, string>();
	const pendingFrameSrcdoc = new WeakMap<HTMLIFrameElement, string>();
	const mountedFrameSrc = new WeakMap<HTMLIFrameElement, string>();
	const mountedSrcdoc = new WeakMap<HTMLIFrameElement, string>();
	const mountedBlank = new WeakSet<HTMLIFrameElement>();
	const startedScripts = new WeakSet<HTMLScriptElement>();
	const loadedLinks = new WeakMap<HTMLLinkElement, string>();
	const rewrittenTextNodes = new WeakSet<Node>();

	const scriptSrcDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLScriptElement.prototype,
		'src',
	);
	if (scriptSrcDesc?.get && scriptSrcDesc.set) {
		Reflect.defineProperty(win.HTMLScriptElement.prototype, 'src', {
			...scriptSrcDesc,
			get() {
				return (
					pendingScriptSrc.get(this as HTMLScriptElement) ??
					(Reflect.apply(nativeGetAttr, this, [ATTR_SCRIPT_CURSRC]) as
						string | null) ??
					Reflect.apply(scriptSrcDesc.get!, this, [])
				);
			},
			set(v: string) {
				const raw = String(v);
				const el = this as HTMLScriptElement;
				if (isExternalUrl(raw)) {
					const resolved = resolveUrl(raw);
					pendingScriptSrc.set(el, resolved);
					if (el.isConnected && isJsScriptType(el.type)) {
						runExternalScript(el, resolved, el.type === 'module');
					}
				} else {
					Reflect.apply(scriptSrcDesc.set!, el, [v]);
				}
			},
		});
	}

	const scriptTextDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLScriptElement.prototype,
		'text',
	);
	if (scriptTextDesc?.get && scriptTextDesc.set) {
		Reflect.defineProperty(win.HTMLScriptElement.prototype, 'text', {
			...scriptTextDesc,
			set(v: string) {
				const raw = String(v ?? '');
				const el = this as HTMLScriptElement;
				const isMod = el.type === 'module';
				Reflect.apply(scriptTextDesc.set!, this, [
					raw.trim() && isJsScriptType(el.type)
						? host.rewriteScript(raw, state.virtualUrl.href, isMod)
						: raw,
				]);
			},
		});
	}

	// `Node.prototype.textContent` (rewrite on set for <script>/<style>, deobfuscate on get for <style>)
	if (nativeTextContentDesc?.set) {
		const nativeTextSet = nativeTextContentDesc.set;
		const nativeTextGet = nativeTextContentDesc.get;
		Reflect.defineProperty(nodeProto, 'textContent', {
			...nativeTextContentDesc,
			get() {
				const val = nativeTextGet
					? Reflect.apply(nativeTextGet, this, [])
					: null;
				if (
					key &&
					typeof val === 'string' &&
					(this as Node).nodeType === 1 &&
					(this as Element).tagName === 'STYLE'
				) {
					return deobfuscateCSS(val, key);
				}
				return val;
			},
			set(v: string | null) {
				if (v !== null && (this as Node).nodeType === 1) {
					const tag = (this as Element).tagName;
					if (tag === 'SCRIPT') {
						const raw = String(v);
						const el = this as HTMLScriptElement;
						const isMod = el.type === 'module';
						Reflect.apply(nativeTextSet, this, [
							raw.trim() && isJsScriptType(el.type)
								? host.rewriteScript(raw, state.virtualUrl.href, isMod)
								: raw,
						]);
						return;
					}
					if (tag === 'STYLE') {
						Reflect.apply(nativeTextSet, this, [
							rewriteStyleCss(String(v), this as HTMLStyleElement),
						]);
						return;
					}
				}
				Reflect.apply(nativeTextSet, this, [v]);
			},
		});
	}

	// `HTMLElement.prototype.innerText` setter for <style> and <script>
	const innerTextDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLElement.prototype,
		'innerText',
	);
	if (innerTextDesc?.set) {
		const nativeInnerTextSet = innerTextDesc.set;
		Reflect.defineProperty(win.HTMLElement.prototype, 'innerText', {
			...innerTextDesc,
			set(v: string) {
				const tag = (this as Element).tagName;
				if (tag === 'STYLE') {
					Reflect.apply(nativeInnerTextSet, this, [
						rewriteStyleCss(String(v ?? ''), this as HTMLStyleElement),
					]);
					return;
				}
				if (tag === 'SCRIPT') {
					const raw = String(v ?? '');
					const el = this as HTMLScriptElement;
					const isMod = el.type === 'module';
					Reflect.apply(nativeInnerTextSet, this, [
						raw.trim() && isJsScriptType(el.type)
							? host.rewriteScript(raw, state.virtualUrl.href, isMod)
							: raw,
					]);
					return;
				}
				Reflect.apply(nativeInnerTextSet, this, [v]);
			},
		});
	}

	// `CharacterData.prototype.data` (+ appendData/insertData/replaceData) &
	// `Node.prototype.nodeValue` when parent is <style> or <script>
	const rewriteIfTextInStyleOrScript = (
		node: Node,
		newText: string,
	): string => {
		const parent = node.parentElement;
		if (!parent) return newText;
		const tag = parent.tagName;
		if (tag === 'STYLE') {
			return rewriteStyleCss(newText, parent as HTMLStyleElement);
		}
		if (tag === 'SCRIPT') {
			const el = parent as HTMLScriptElement;
			if (!isJsScriptType(el.type)) return newText;
			const isMod = el.type === 'module';
			return newText.trim()
				? host.rewriteScript(newText, state.virtualUrl.href, isMod)
				: newText;
		}
		return newText;
	};

	if (nativeDataDesc?.set) {
		const nativeDataSet = nativeDataDesc.set;
		Reflect.defineProperty(charDataProto, 'data', {
			...nativeDataDesc,
			set(v: string) {
				const raw = String(v ?? '');
				const out =
					(this as Node).nodeType === 3
						? rewriteIfTextInStyleOrScript(this as Node, raw)
						: raw;
				rewrittenTextNodes.add(this as Node);
				Reflect.apply(nativeDataSet, this, [out]);
			},
		});
	}

	if (nativeNodeValueDesc?.set) {
		const nativeNodeValSet = nativeNodeValueDesc.set;
		Reflect.defineProperty(nodeProto, 'nodeValue', {
			...nativeNodeValueDesc,
			set(v: string | null) {
				if (v !== null && (this as Node).nodeType === 3) {
					const out = rewriteIfTextInStyleOrScript(this as Node, String(v));
					rewrittenTextNodes.add(this as Node);
					Reflect.apply(nativeNodeValSet, this, [out]);
					return;
				}
				Reflect.apply(nativeNodeValSet, this, [v]);
			},
		});
	}

	for (const cdMethod of ['appendData', 'insertData', 'replaceData'] as const) {
		const nativeMethod = charDataProto[cdMethod] as Function | undefined;
		if (!nativeMethod) continue;
		(charDataProto as unknown as Record<string, unknown>)[cdMethod] = function (
			this: Node,
			...args: unknown[]
		) {
			Reflect.apply(nativeMethod, this, args);
			if (this.nodeType === 3 && nativeDataDesc?.get && nativeDataDesc?.set) {
				const parent = this.parentElement;
				if (
					parent &&
					(parent.tagName === 'STYLE' || parent.tagName === 'SCRIPT')
				) {
					const cur = String(Reflect.apply(nativeDataDesc.get, this, []));
					const next = rewriteIfTextInStyleOrScript(this, cur);
					if (next !== cur) Reflect.apply(nativeDataDesc.set, this, [next]);
				}
			}
		};
	}

	const imgSrcDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLImageElement.prototype,
		'src',
	);
	const virtualImgSrc = new WeakMap<HTMLImageElement, string>();
	const loadDirectImg = (
		img: HTMLImageElement,
		rawUrl: string,
		preResolved = false,
	) => {
		if (state.signal.aborted) return;
		const resolved = preResolved ? rawUrl : resolveUrl(rawUrl);
		virtualImgSrc.set(img, resolved);
		void host
			.fetchBlobUrl(resolved, state.signal)
			.then((blobUrl) => {
				if (state.signal.aborted || virtualImgSrc.get(img) !== resolved) return;
				if (imgSrcDesc?.set) Reflect.apply(imgSrcDesc.set, img, [blobUrl]);
			})
			.catch(() => {
				if (!state.signal.aborted) img.dispatchEvent(new win.Event('error'));
			});
	};
	if (imgSrcDesc?.get && imgSrcDesc.set) {
		Reflect.defineProperty(win.HTMLImageElement.prototype, 'src', {
			...imgSrcDesc,
			get() {
				const v = virtualImgSrc.get(this as HTMLImageElement);
				if (v !== undefined) return v;
				return Reflect.apply(imgSrcDesc.get!, this, []);
			},
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) loadDirectImg(this as HTMLImageElement, raw);
				else {
					virtualImgSrc.delete(this as HTMLImageElement);
					Reflect.apply(imgSrcDesc.set!, this, [v]);
				}
			},
		});
	}

	const imgCurSrcDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLImageElement.prototype,
		'currentSrc',
	);
	if (imgCurSrcDesc?.get) {
		Reflect.defineProperty(win.HTMLImageElement.prototype, 'currentSrc', {
			...imgCurSrcDesc,
			get() {
				const v = virtualImgSrc.get(this as HTMLImageElement);
				if (v !== undefined) return v;
				return Reflect.apply(imgCurSrcDesc.get!, this, []);
			},
		});
	}

	// `srcset` support on <img> and <source>
	const imgSrcsetDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLImageElement.prototype,
		'srcset',
	);
	const srcSrcsetDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLSourceElement.prototype,
		'srcset',
	);
	const loadDirectSrcset = (el: Element, rawSrcset: string) => {
		if (state.signal.aborted || !rawSrcset.trim()) return;
		const candidates = parseSrcset(rawSrcset, state.virtualUrl.href);
		const setter =
			el.tagName === 'SOURCE' ? srcSrcsetDesc?.set : imgSrcsetDesc?.set;
		void Promise.all(
			candidates.map(async (c) => {
				if (!isExternalUrl(c.url)) return c;
				try {
					const blob = await host.fetchBlobUrl(c.url, state.signal);
					return { url: blob, descriptor: c.descriptor };
				} catch {
					return { url: 'data:,', descriptor: c.descriptor };
				}
			}),
		).then((resolved) => {
			if (state.signal.aborted) return;
			let built = '';
			for (let i = 0; i < resolved.length; i++) {
				const c = resolved[i]!;
				const part = c.descriptor ? `${c.url} ${c.descriptor}` : c.url;
				built = i === 0 ? part : `${built}, ${part}`;
			}
			if (setter) Reflect.apply(setter, el, [built]);
			else Reflect.apply(nativeSetAttr, el, ['srcset', built]);
		});
	};
	if (imgSrcsetDesc?.set) {
		Reflect.defineProperty(win.HTMLImageElement.prototype, 'srcset', {
			...imgSrcsetDesc,
			set(v: string) {
				loadDirectSrcset(this as Element, String(v ?? ''));
			},
		});
	}
	if (srcSrcsetDesc?.set) {
		Reflect.defineProperty(win.HTMLSourceElement.prototype, 'srcset', {
			...srcSrcsetDesc,
			set(v: string) {
				loadDirectSrcset(this as Element, String(v ?? ''));
			},
		});
	}

	// `<video poster>` support
	const videoPosterDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLVideoElement.prototype,
		'poster',
	);
	const loadDirectPoster = (
		video: HTMLVideoElement,
		rawUrl: string,
		preResolved = false,
	) => {
		if (state.signal.aborted) return;
		const resolved = preResolved ? rawUrl : resolveUrl(rawUrl);
		void host
			.fetchBlobUrl(resolved, state.signal)
			.then((blobUrl) => {
				if (state.signal.aborted) return;
				if (videoPosterDesc?.set)
					Reflect.apply(videoPosterDesc.set, video, [blobUrl]);
			})
			.catch(() => {});
	};
	if (videoPosterDesc?.set) {
		Reflect.defineProperty(win.HTMLVideoElement.prototype, 'poster', {
			...videoPosterDesc,
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) loadDirectPoster(this as HTMLVideoElement, raw);
				else Reflect.apply(videoPosterDesc.set!, this, [v]);
			},
		});
	}

	// Media elements (<video>, <audio>, <source>) + `new win.Audio(url)`
	const mediaSrcSetters = new Map<string, (this: Element, v: string) => void>();
	const mediaDesc = win.HTMLMediaElement?.prototype
		? Reflect.getOwnPropertyDescriptor(win.HTMLMediaElement.prototype, 'src')
		: undefined;
	if (mediaDesc?.set) {
		const nativeMediaSet = mediaDesc.set;
		mediaSrcSetters.set('VIDEO', nativeMediaSet);
		mediaSrcSetters.set('AUDIO', nativeMediaSet);
		Reflect.defineProperty(win.HTMLMediaElement.prototype, 'src', {
			...mediaDesc,
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) loadDirectMedia(this as Element, raw, false);
				else Reflect.apply(nativeMediaSet, this, [v]);
			},
		});
	}
	const sourceDesc = win.HTMLSourceElement?.prototype
		? Reflect.getOwnPropertyDescriptor(win.HTMLSourceElement.prototype, 'src')
		: undefined;
	if (sourceDesc?.set) {
		const nativeSourceSet = sourceDesc.set;
		mediaSrcSetters.set('SOURCE', nativeSourceSet);
		Reflect.defineProperty(win.HTMLSourceElement.prototype, 'src', {
			...sourceDesc,
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) loadDirectMedia(this as Element, raw, false);
				else Reflect.apply(nativeSourceSet, this, [v]);
			},
		});
	}

	const loadDirectMedia = (
		el: Element,
		rawUrl: string,
		preResolved = false,
	) => {
		if (state.signal.aborted) return;
		const resolved = preResolved ? rawUrl : resolveUrl(rawUrl);
		const setter = mediaSrcSetters.get(el.tagName);
		void host
			.fetchBlobUrl(resolved, state.signal)
			.then((blobUrl) => {
				if (state.signal.aborted) return;
				if (setter) Reflect.apply(setter, el, [blobUrl]);
				else Reflect.apply(nativeSetAttr, el, ['src', blobUrl]);
			})
			.catch(() => {
				if (!state.signal.aborted) el.dispatchEvent(new win.Event('error'));
			});
	};

	const NativeAudio = win.Audio;
	if (typeof NativeAudio === 'function') {
		win.Audio = new Proxy(NativeAudio, {
			construct(target, args: unknown[], newTarget) {
				const raw = args[0] !== undefined ? String(args[0]) : '';
				if (raw && isExternalUrl(raw)) {
					const el = Reflect.construct(
						target,
						[],
						newTarget,
					) as HTMLAudioElement;
					loadDirectMedia(el, raw, false);
					return el;
				}
				return Reflect.construct(target, args, newTarget);
			},
		});
	}

	// `<svg><image href>` support
	const loadDirectSvgImage = (
		el: Element,
		rawUrl: string,
		preResolved = false,
	) => {
		if (state.signal.aborted) return;
		const resolved = preResolved ? rawUrl : resolveUrl(rawUrl);
		void host
			.fetchBlobUrl(resolved, state.signal)
			.then((blobUrl) => {
				if (state.signal.aborted) return;
				Reflect.apply(nativeSetAttr, el, ['href', blobUrl]);
			})
			.catch(() => {});
	};

	const linkHrefDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLLinkElement.prototype,
		'href',
	);
	if (linkHrefDesc?.get && linkHrefDesc.set) {
		Reflect.defineProperty(win.HTMLLinkElement.prototype, 'href', {
			...linkHrefDesc,
			get() {
				return (
					pendingLinkHref.get(this as HTMLLinkElement) ??
					Reflect.apply(linkHrefDesc.get!, this, [])
				);
			},
			set(v: string) {
				const raw = String(v);
				const el = this as HTMLLinkElement;
				if (isExternalUrl(raw)) {
					const resolved = resolveUrl(raw);
					pendingLinkHref.set(el, resolved);
					if (el.isConnected && isStylesheetRel(el.rel)) {
						loadDirectStylesheet(el, resolved);
					}
				} else {
					Reflect.apply(linkHrefDesc.set!, el, [v]);
				}
			},
		});
	}

	const metaHttpEquivDesc = win.HTMLMetaElement?.prototype
		? Reflect.getOwnPropertyDescriptor(
				win.HTMLMetaElement.prototype,
				'httpEquiv',
			)
		: undefined;
	if (metaHttpEquivDesc?.set) {
		Reflect.defineProperty(win.HTMLMetaElement.prototype, 'httpEquiv', {
			...metaHttpEquivDesc,
			set(v: string) {
				if (isBlockedHttpEquiv(String(v ?? ''))) {
					return;
				}
				Reflect.apply(metaHttpEquivDesc.set!, this, [v]);
			},
		});
	}

	const linkRelDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLLinkElement.prototype,
		'rel',
	);
	if (linkRelDesc?.set) {
		Reflect.defineProperty(win.HTMLLinkElement.prototype, 'rel', {
			...linkRelDesc,
			set(v: string) {
				Reflect.apply(linkRelDesc.set!, this, [v]);
				const el = this as HTMLLinkElement;
				if (el.isConnected && isStylesheetRel(String(v))) {
					const href = pendingLinkHref.get(el);
					if (href) loadDirectStylesheet(el, href);
				}
			},
		});
	}

	const iframeProto = win.HTMLIFrameElement.prototype;
	const nativeContentWinGet = Reflect.getOwnPropertyDescriptor(
		iframeProto,
		'contentWindow',
	)?.get;
	const nativeContentDocGet = Reflect.getOwnPropertyDescriptor(
		iframeProto,
		'contentDocument',
	)?.get;
	const blankLoadWatched = new WeakSet<HTMLIFrameElement>();
	const blankShimming = new WeakSet<HTMLIFrameElement>();

	// Ensure a connected same-origin blank iframe has the direct shim installed
	// on its CURRENT contentWindow (Firefox replaces contentWindow asynchronously
	// on about:blank navigation, which would otherwise drop the shim before an
	// ad's onload handler calls contentDocument.write()).
	const ensureBlankShim = (iframeEl: HTMLIFrameElement) => {
		if (!iframeEl.isConnected || !nativeContentWinGet) return;
		if (blankShimming.has(iframeEl)) return;
		if (!blankLoadWatched.has(iframeEl)) {
			blankLoadWatched.add(iframeEl);
			iframeEl.addEventListener('load', () => {
				if (mountedFrameSrc.has(iframeEl) || pendingFrameSrcdoc.has(iframeEl))
					return;
				ensureBlankShim(iframeEl);
			});
		}
		blankShimming.add(iframeEl);
		try {
			const cw = Reflect.apply(nativeContentWinGet, iframeEl, []) as
				(Window & Record<string | symbol, unknown>) | null;
			if (!cw || cw[STATE_KEY]) return;
			mountedBlank.add(iframeEl);
			host.installBlankChild(
				iframeEl,
				state.virtualUrl,
				state.topWin,
				state.frame,
				state.signal,
			);
		} catch {
			// cross-origin or detached
		} finally {
			blankShimming.delete(iframeEl);
		}
	};

	if (nativeContentWinGet) {
		const cwDesc = Reflect.getOwnPropertyDescriptor(
			iframeProto,
			'contentWindow',
		)!;
		Reflect.defineProperty(iframeProto, 'contentWindow', {
			...cwDesc,
			get() {
				const el = this as HTMLIFrameElement;
				if (
					el.isConnected &&
					!mountedFrameSrc.has(el) &&
					!pendingFrameSrcdoc.has(el)
				) {
					ensureBlankShim(el);
				}
				return Reflect.apply(nativeContentWinGet, el, []);
			},
		});
	}
	if (nativeContentDocGet) {
		const cdDesc = Reflect.getOwnPropertyDescriptor(
			iframeProto,
			'contentDocument',
		)!;
		Reflect.defineProperty(iframeProto, 'contentDocument', {
			...cdDesc,
			get() {
				const el = this as HTMLIFrameElement;
				if (
					el.isConnected &&
					!mountedFrameSrc.has(el) &&
					!pendingFrameSrcdoc.has(el)
				) {
					ensureBlankShim(el);
				}
				return Reflect.apply(nativeContentDocGet, el, []);
			},
		});
	}

	onCaptureLoad = (ev: Event) => {
		const t = ev.target;
		if (
			t &&
			(t as Node).nodeType === 1 &&
			(t as Element).tagName === 'IFRAME'
		) {
			const f = t as HTMLIFrameElement;
			if (!mountedFrameSrc.has(f) && !pendingFrameSrcdoc.has(f)) {
				ensureBlankShim(f);
			}
		}
	};
	doc.addEventListener('load', onCaptureLoad, true);

	const nativeGetSvgDoc = (
		iframeProto as unknown as { getSVGDocument?: () => Document | null }
	).getSVGDocument;
	if (typeof nativeGetSvgDoc === 'function') {
		(
			iframeProto as unknown as { getSVGDocument: () => Document | null }
		).getSVGDocument = function () {
			const el = this as HTMLIFrameElement;
			if (
				el.isConnected &&
				!mountedFrameSrc.has(el) &&
				!pendingFrameSrcdoc.has(el)
			) {
				ensureBlankShim(el);
			}
			return Reflect.apply(nativeGetSvgDoc, el, []) as Document | null;
		};
	}

	const mountJsIframeSrc = (iframeEl: HTMLIFrameElement, jsUrl: string) => {
		Reflect.apply(nativeRemoveAttr, iframeEl, ['src']);
		ensureBlankShim(iframeEl);
		const expr = jsUrl.slice('javascript:'.length).trim();
		if (!expr) return;
		try {
			const cw = nativeContentWinGet
				? (Reflect.apply(nativeContentWinGet, iframeEl, []) as Window | null)
				: null;
			const childEval = cw ? host.windowEvals.get(cw) : undefined;
			const result = childEval
				? childEval(expr)
				: Reflect.apply(rawEval, win, [
						host.rewriteScript(expr, state.virtualUrl.href, false),
					]);
			if (typeof result === 'string') {
				void host.mountSrcdocChild(
					iframeEl,
					result,
					state.virtualUrl,
					state.topWin,
					state.frame,
					state.signal,
				);
				return;
			}
		} catch (err) {
			host.onError?.({
				url: state.virtualUrl.href,
				stage: 'script',
				error: err,
			});
		}
	};

	const iframeSrcDesc = Reflect.getOwnPropertyDescriptor(iframeProto, 'src');
	if (iframeSrcDesc?.get && iframeSrcDesc.set) {
		Reflect.defineProperty(iframeProto, 'src', {
			...iframeSrcDesc,
			get() {
				return (
					pendingFrameSrc.get(this as HTMLIFrameElement) ??
					Reflect.apply(iframeSrcDesc.get!, this, [])
				);
			},
			set(v: string) {
				const raw = String(v);
				const trimmed = raw.trim();
				const el = this as HTMLIFrameElement;
				if (isJavascriptScheme(trimmed)) {
					pendingFrameSrc.set(el, raw);
					if (el.isConnected) mountJsIframeSrc(el, trimmed);
					return;
				}
				if (isExternalUrl(raw)) {
					const resolved = resolveUrl(raw);
					pendingFrameSrc.set(el, resolved);
					if (el.isConnected) {
						mountedFrameSrc.set(el, resolved);
						void host.mountChild(
							el,
							resolved,
							state.topWin,
							state.frame,
							state.signal,
						);
					}
				} else if (
					(!trimmed || isAboutBlank(trimmed)) &&
					!pendingFrameSrc.has(el) &&
					!mountedFrameSrc.has(el)
				) {
					// Already blank: skip native about:blank navigation so Firefox
					// does not asynchronously wipe the shimmed contentWindow.
					if (el.isConnected) ensureBlankShim(el);
				} else {
					pendingFrameSrc.delete(el);
					mountedFrameSrc.delete(el);
					Reflect.apply(iframeSrcDesc.set!, el, [v]);
					if (el.isConnected && (!trimmed || isAboutBlank(trimmed))) {
						ensureBlankShim(el);
					}
				}
			},
		});
	}

	const iframeSrcdocDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLIFrameElement.prototype,
		'srcdoc',
	);
	if (iframeSrcdocDesc?.get && iframeSrcdocDesc.set) {
		Reflect.defineProperty(win.HTMLIFrameElement.prototype, 'srcdoc', {
			...iframeSrcdocDesc,
			get() {
				return (
					pendingFrameSrcdoc.get(this as HTMLIFrameElement) ??
					Reflect.apply(iframeSrcdocDesc.get!, this, [])
				);
			},
			set(v: string) {
				const html = String(v ?? '');
				const el = this as HTMLIFrameElement;
				pendingFrameSrcdoc.set(el, html);
				if (el.isConnected) {
					mountedSrcdoc.set(el, html);
					void host.mountSrcdocChild(
						el,
						html,
						state.virtualUrl,
						state.topWin,
						state.frame,
						state.signal,
					);
				}
			},
		});
	}

	// SafeFrame-safe `HTMLIFrameElement.prototype.name` & `HTMLFrameElement.prototype.name`
	for (const frameProto of [
		win.HTMLIFrameElement?.prototype,
		win.HTMLFrameElement?.prototype,
	]) {
		if (!frameProto) continue;
		const fNameDesc = Reflect.getOwnPropertyDescriptor(frameProto, 'name');
		if (!fNameDesc?.get || !fNameDesc.set) continue;
		Reflect.defineProperty(frameProto, 'name', {
			...fNameDesc,
			get() {
				const el = this as HTMLIFrameElement;
				const stored = host.rawIframeNames.get(el);
				if (stored !== undefined) return stored;
				const raw = String(Reflect.apply(fNameDesc.get!, el, []));
				return key && raw ? deobfuscateId(raw, key) : raw;
			},
			set(v: string) {
				const el = this as HTMLIFrameElement;
				const str = String(v ?? '');
				host.rawIframeNames.set(el, str);
				Reflect.apply(fNameDesc.set!, el, [
					key
						? isSafeFramePayload(str)
							? shortSafeFrameToken(str, key)
							: obfuscateId(str, key)
						: str,
				]);
			},
		});
	}

	const runExternalScript = (
		scriptEl: HTMLScriptElement,
		resolved: string,
		isModule: boolean,
		fromParser = false,
	) => {
		if (state.signal.aborted || startedScripts.has(scriptEl)) return;
		startedScripts.add(scriptEl);
		pendingScriptSrc.set(scriptEl, resolved);
		const isAsync = fromParser
			? Boolean(Reflect.apply(nativeHasAttr, scriptEl, ['async']))
			: scriptEl.async;

		if (isModule) {
			const blobPromise = host.fetchScriptBlobUrl(resolved, true, state.signal);
			void blobPromise
				.then((blobUrl) => {
					if (state.signal.aborted) return;
					if (fromParser) {
						// Setting .src on a parser-created <script> is a no-op; spawn a fresh
						// module runner and forward load/error events to the original element.
						const runner = win.document.createElement('script');
						runner.type = 'module';
						startedScripts.add(runner);
						runner.addEventListener('load', () => {
							if (!state.signal.aborted)
								scriptEl.dispatchEvent(new win.Event('load'));
						});
						runner.addEventListener('error', () => {
							if (!state.signal.aborted)
								scriptEl.dispatchEvent(new win.Event('error'));
						});
						if (scriptSrcDesc?.set)
							Reflect.apply(scriptSrcDesc.set, runner, [blobUrl]);
						const parent = scriptEl.parentNode;
						if (parent) {
							Reflect.apply(nativeInsertBefore, parent, [
								runner,
								scriptEl.nextSibling,
							]);
						} else {
							Reflect.apply(
								nativeAppendChild,
								win.document.head || win.document.documentElement,
								[runner],
							);
						}
					} else if (scriptSrcDesc?.set) {
						Reflect.apply(scriptSrcDesc.set, scriptEl, [blobUrl]);
					}
				})
				.catch(() => {
					if (!state.signal.aborted)
						scriptEl.dispatchEvent(new win.Event('error'));
				});
			return;
		}

		const codePromise = host.fetchScript(resolved, false, state.signal);
		const execute = async () => {
			try {
				const code = await codePromise;
				if (state.signal.aborted) return;
				evalClassicScript(scriptEl, code, resolved);
			} catch {
				if (!state.signal.aborted) {
					try {
						scriptEl.dispatchEvent(new win.Event('error'));
					} catch {
						// ignore
					}
				}
			}
		};

		if (isAsync) {
			void execute();
		} else {
			state.pendingSyncScripts++;
			const run = async () => {
				try {
					await execute();
				} finally {
					state.pendingSyncScripts = Math.max(0, state.pendingSyncScripts - 1);
				}
			};
			state.scriptQueue = state.scriptQueue.then(run, run);
		}
	};

	const loadDirectStylesheet = (linkEl: HTMLLinkElement, resolved: string) => {
		if (state.signal.aborted || loadedLinks.get(linkEl) === resolved) return;
		loadedLinks.set(linkEl, resolved);
		void host
			.fetchStylesheet(resolved, state.signal)
			.then((css) => {
				if (state.signal.aborted) return;
				const style = win.document.createElement('style');
				if (linkEl.media) style.media = linkEl.media;
				if (nativeTextContentDesc?.set) {
					Reflect.apply(nativeTextContentDesc.set, style, [css]);
				}
				const parent = linkEl.parentNode;
				if (parent) {
					Reflect.apply(nativeInsertBefore, parent, [
						style,
						linkEl.nextSibling,
					]);
				} else {
					Reflect.apply(
						nativeAppendChild,
						win.document.head || win.document.documentElement,
						[style],
					);
				}
				linkEl.dispatchEvent(new win.Event('load'));
			})
			.catch(() => {
				if (!state.signal.aborted) linkEl.dispatchEvent(new win.Event('error'));
			});
	};

	const hydrateElement = (el: Element, executeScripts: boolean) => {
		const tag = el.tagName;
		if (tag === 'SCRIPT') {
			if (!executeScripts) return;
			const scriptEl = el as HTMLScriptElement;
			if (Reflect.apply(nativeHasAttr, scriptEl, [ATTR_SCRIPT_INLINE])) {
				Reflect.apply(nativeRemoveAttr, scriptEl, [ATTR_SCRIPT_INLINE]);
				Reflect.apply(nativeRemoveAttr, scriptEl, ['type']);
				if (!startedScripts.has(scriptEl)) {
					startedScripts.add(scriptEl);
					const code = scriptEl.textContent || '';
					state.scriptQueue = state.scriptQueue.then(() => {
						if (!state.signal.aborted && code.trim()) {
							evalClassicScript(scriptEl, code, state.virtualUrl.href);
						}
					});
				}
				return;
			}
			const placeholder = Reflect.apply(nativeGetAttr, scriptEl, [
				ATTR_SCRIPT_SRC,
			]) as string | null;
			const src =
				placeholder ||
				pendingScriptSrc.get(scriptEl) ||
				(Reflect.apply(nativeGetAttr, scriptEl, ['src']) as string | null);
			if (src && (placeholder || isExternalUrl(src))) {
				const resolved = placeholder ? src : resolveUrl(src);
				const isModule =
					scriptEl.type === 'module' ||
					Reflect.apply(nativeHasAttr, scriptEl, [ATTR_SCRIPT_MODULE]);
				if (!isModule && !isJsScriptType(scriptEl.type)) return;
				if (placeholder)
					Reflect.apply(nativeRemoveAttr, scriptEl, [ATTR_SCRIPT_SRC]);
				Reflect.apply(nativeRemoveAttr, scriptEl, ['src']);
				runExternalScript(
					scriptEl,
					resolved,
					Boolean(isModule),
					Boolean(placeholder),
				);
			}
		} else if (tag === 'IMG') {
			const imgEl = el as HTMLImageElement;
			const placeholder = Reflect.apply(nativeGetAttr, imgEl, [
				ATTR_IMG_SRC,
			]) as string | null;
			if (placeholder) {
				Reflect.apply(nativeRemoveAttr, imgEl, [ATTR_IMG_SRC]);
				loadDirectImg(imgEl, placeholder, true);
			}
			const ss = Reflect.apply(nativeGetAttr, imgEl, [ATTR_SRCSET]) as
				string | null;
			if (ss) {
				Reflect.apply(nativeRemoveAttr, imgEl, [ATTR_SRCSET]);
				loadDirectSrcset(imgEl, ss);
			}
		} else if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') {
			const placeholder = Reflect.apply(nativeGetAttr, el, [ATTR_MEDIA_SRC]) as
				string | null;
			if (placeholder) {
				Reflect.apply(nativeRemoveAttr, el, [ATTR_MEDIA_SRC]);
				loadDirectMedia(el, placeholder, true);
			}
			if (tag === 'VIDEO') {
				const p = Reflect.apply(nativeGetAttr, el, [ATTR_POSTER]) as
					string | null;
				if (p) {
					Reflect.apply(nativeRemoveAttr, el, [ATTR_POSTER]);
					loadDirectPoster(el as HTMLVideoElement, p, true);
				}
			}
			if (tag === 'SOURCE') {
				const ss = Reflect.apply(nativeGetAttr, el, [ATTR_SRCSET]) as
					string | null;
				if (ss) {
					Reflect.apply(nativeRemoveAttr, el, [ATTR_SRCSET]);
					loadDirectSrcset(el, ss);
				}
			}
		} else if (
			tag === 'image' ||
			tag === 'IMAGE' ||
			tag === 'feImage' ||
			tag === 'FEIMAGE'
		) {
			const si = Reflect.apply(nativeGetAttr, el, [ATTR_SVG_IMAGE]) as
				string | null;
			if (si) {
				Reflect.apply(nativeRemoveAttr, el, [ATTR_SVG_IMAGE]);
				loadDirectSvgImage(el, si, true);
			}
		} else if (tag === 'LINK') {
			const linkEl = el as HTMLLinkElement;
			const placeholder = Reflect.apply(nativeGetAttr, linkEl, [
				ATTR_LINK_HREF,
			]) as string | null;
			if (placeholder) {
				Reflect.apply(nativeRemoveAttr, linkEl, [ATTR_LINK_HREF]);
				loadDirectStylesheet(linkEl, placeholder);
				return;
			}
			const rel = Reflect.apply(nativeGetAttr, linkEl, ['rel']) as
				string | null;
			const rawAttrHref = Reflect.apply(nativeGetAttr, linkEl, ['href']) as
				string | null;
			if (rawAttrHref && isExternalUrl(rawAttrHref)) {
				const resolved = resolveUrl(rawAttrHref);
				pendingLinkHref.set(linkEl, resolved);
				Reflect.apply(nativeRemoveAttr, linkEl, ['href']);
			}
			const href = pendingLinkHref.get(linkEl) || rawAttrHref;
			if (isStylesheetRel(rel) && href && isExternalUrl(href)) {
				const resolved = resolveUrl(href);
				loadDirectStylesheet(linkEl, resolved);
			}
		} else if (tag === 'IFRAME') {
			const iframeEl = el as HTMLIFrameElement;
			const rawName = Reflect.apply(nativeGetAttr, iframeEl, [
				ATTR_RAW_NAME,
			]) as string | null;
			if (rawName !== null) {
				Reflect.apply(nativeRemoveAttr, iframeEl, [ATTR_RAW_NAME]);
				host.rawIframeNames.set(iframeEl, rawName);
			}
			const placeholderSrcdoc = Reflect.apply(nativeGetAttr, iframeEl, [
				ATTR_FRAME_SRCDOC,
			]) as string | null;
			if (placeholderSrcdoc !== null) {
				Reflect.apply(nativeRemoveAttr, iframeEl, [ATTR_FRAME_SRCDOC]);
				pendingFrameSrcdoc.set(iframeEl, placeholderSrcdoc);
				mountedSrcdoc.set(iframeEl, placeholderSrcdoc);
				void host.mountSrcdocChild(
					iframeEl,
					placeholderSrcdoc,
					state.virtualUrl,
					state.topWin,
					state.frame,
					state.signal,
				);
				return;
			}
			const srcdoc = pendingFrameSrcdoc.get(iframeEl);
			if (srcdoc !== undefined) {
				if (mountedSrcdoc.get(iframeEl) !== srcdoc) {
					mountedSrcdoc.set(iframeEl, srcdoc);
					void host.mountSrcdocChild(
						iframeEl,
						srcdoc,
						state.virtualUrl,
						state.topWin,
						state.frame,
						state.signal,
					);
				}
				return;
			}
			const placeholderSrc = Reflect.apply(nativeGetAttr, iframeEl, [
				ATTR_FRAME_SRC,
			]) as string | null;
			const src =
				placeholderSrc ||
				pendingFrameSrc.get(iframeEl) ||
				(Reflect.apply(nativeGetAttr, iframeEl, ['src']) as string | null);
			if (placeholderSrc)
				Reflect.apply(nativeRemoveAttr, iframeEl, [ATTR_FRAME_SRC]);
			const trimmedSrc = src ? src.trim() : '';
			if (trimmedSrc && startsWithJavascriptScheme(trimmedSrc)) {
				Reflect.apply(nativeRemoveAttr, iframeEl, ['src']);
				if (mountedFrameSrc.get(iframeEl) !== src) {
					mountedFrameSrc.set(iframeEl, src!);
					mountJsIframeSrc(iframeEl, trimmedSrc);
				}
				return;
			}
			if (src && (placeholderSrc || isExternalUrl(src))) {
				const resolved = placeholderSrc ? src : resolveUrl(src);
				pendingFrameSrc.set(iframeEl, resolved);
				Reflect.apply(nativeRemoveAttr, iframeEl, ['src']);
				if (mountedFrameSrc.get(iframeEl) !== resolved) {
					mountedFrameSrc.set(iframeEl, resolved);
					void host.mountChild(
						iframeEl,
						resolved,
						state.topWin,
						state.frame,
						state.signal,
					);
				}
			} else {
				const nativeSrc = Reflect.apply(nativeGetAttr, iframeEl, ['src']) as
					string | null;
				if (nativeSrc !== null) {
					const trimmedSrc = nativeSrc.trim();
					if (
						!trimmedSrc ||
						(trimmedSrc.length === 11 &&
							(trimmedSrc === 'about:blank' ||
								trimmedSrc.toLowerCase() === 'about:blank'))
					) {
						Reflect.apply(nativeRemoveAttr, iframeEl, ['src']);
					}
				}
				ensureBlankShim(iframeEl);
			}
		}
	};

	const hydrateSubtree = (
		root: Element | Document | ShadowRoot,
		executeScripts: boolean,
	) => {
		if (root.nodeType === 1) {
			const el = root as Element;
			if (!el.isConnected) return;
			hydrateElement(el, executeScripts);
			if (el.shadowRoot) hydrateSubtree(el.shadowRoot, executeScripts);
			if (!el.firstElementChild) return;
		}
		const qsaFn =
			root.nodeType === 9
				? nativeDocQSA
				: root.nodeType === 11
					? nativeFragQSA
					: nativeQSA;
		const nodes = Reflect.apply(qsaFn, root, [
			HYDRATE_SELECTOR,
		]) as NodeListOf<Element>;
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i]!;
			hydrateElement(node, executeScripts);
			if (node.shadowRoot) hydrateSubtree(node.shadowRoot, executeScripts);
		}
	};

	// Rewrite incoming Text/string children BEFORE inserting into <style> or <script>.
	const rewriteChildForContainer = (
		container: Node | null,
		child: Node | string,
	): Node | string => {
		if (!container || container.nodeType !== 1) return child;
		const tag = (container as Element).tagName;
		if (tag !== 'STYLE' && tag !== 'SCRIPT') return child;
		const rewriteText = (raw: string): string => {
			if (tag === 'STYLE') {
				return rewriteStyleCss(raw, container as HTMLStyleElement);
			}
			const scriptEl = container as HTMLScriptElement;
			if (!isJsScriptType(scriptEl.type)) return raw;
			const isMod = scriptEl.type === 'module';
			return raw.trim()
				? host.rewriteScript(raw, state.virtualUrl.href, isMod)
				: raw;
		};
		if (typeof child === 'string') return rewriteText(child);
		if (child.nodeType === 3 && !rewrittenTextNodes.has(child)) {
			rewrittenTextNodes.add(child);
			if (nativeDataDesc?.get && nativeDataDesc?.set) {
				const raw = String(Reflect.apply(nativeDataDesc.get, child, []));
				const out = rewriteText(raw);
				if (out !== raw) Reflect.apply(nativeDataDesc.set, child, [out]);
			}
		} else if (child.nodeType === 11) {
			const kids = child.childNodes;
			for (let i = 0; i < kids.length; i++) {
				rewriteChildForContainer(container, kids[i]!);
			}
		}
		return child;
	};

	// Snapshot DocumentFragment element children BEFORE native insertion empties the fragment!
	const snapshotInserted = (node: Node): Element[] | null => {
		if (node.nodeType === 11) {
			const ch = (node as DocumentFragment).children;
			const chLen = ch.length;
			const out = new Array<Element>(chLen);
			for (let i = 0; i < chLen; i++) out[i] = ch[i];
			return out;
		}
		return null;
	};

	const finishInserted = (node: Node, fragKids: Element[] | null) => {
		if (fragKids) {
			for (let i = 0; i < fragKids.length; i++) {
				hydrateSubtree(fragKids[i]!, true);
			}
		} else if (node.nodeType === 1) {
			hydrateSubtree(node as Element, true);
		}
	};

	// --- Node & Element & CharacterData DOM insertion hooks ---
	nodeProto.appendChild = function <T extends Node>(child: T): T {
		rewriteChildForContainer(this, child);
		const fragKids = snapshotInserted(child);
		const res = Reflect.apply(nativeAppendChild, this, [child]) as T;
		finishInserted(child, fragKids);
		return res;
	};

	nodeProto.insertBefore = function <T extends Node>(
		child: T,
		ref: Node | null,
	): T {
		rewriteChildForContainer(this, child);
		const fragKids = snapshotInserted(child);
		const res = Reflect.apply(nativeInsertBefore, this, [child, ref]) as T;
		finishInserted(child, fragKids);
		return res;
	};

	nodeProto.replaceChild = function <T extends Node>(node: Node, child: T): T {
		rewriteChildForContainer(this, node);
		const fragKids = snapshotInserted(node);
		const res = Reflect.apply(nativeReplaceChild, this, [node, child]) as T;
		finishInserted(node, fragKids);
		return res;
	};

	for (const proto of [elProto, docProto, fragProto]) {
		for (const methodName of [
			'append',
			'prepend',
			'replaceChildren',
		] as const) {
			const nativeMethod = (proto as unknown as Record<string, Function>)[
				methodName
			];
			if (!nativeMethod) continue;
			(proto as unknown as Record<string, unknown>)[methodName] = function (
				this: Node,
				...nodes: (Node | string)[]
			) {
				const len = nodes.length;
				if (len === 0) {
					Reflect.apply(nativeMethod, this, []);
					return;
				}
				if (len === 1) {
					const rw = rewriteChildForContainer(this, nodes[0]!);
					const snap = typeof rw === 'string' ? null : snapshotInserted(rw);
					Reflect.apply(nativeMethod, this, [rw]);
					if (rw && typeof rw !== 'string') finishInserted(rw, snap!);
					return;
				}
				const snapshots = new Array<Element[] | null>(len);
				const mapped = new Array<Node | string>(len);
				for (let i = 0; i < len; i++) {
					const rw = rewriteChildForContainer(this, nodes[i]!);
					snapshots[i] = typeof rw === 'string' ? null : snapshotInserted(rw);
					mapped[i] = rw;
				}
				Reflect.apply(nativeMethod, this, mapped);
				for (let i = 0; i < len; i++) {
					const n = mapped[i];
					if (n && typeof n !== 'string') finishInserted(n, snapshots[i]!);
				}
			};
		}
	}

	for (const proto of [elProto, charDataProto]) {
		for (const methodName of ['after', 'before', 'replaceWith'] as const) {
			const nativeMethod = (proto as unknown as Record<string, Function>)[
				methodName
			];
			if (!nativeMethod) continue;
			(proto as unknown as Record<string, unknown>)[methodName] = function (
				this: Node,
				...nodes: (Node | string)[]
			) {
				const parent = this.parentNode;
				const len = nodes.length;
				if (len === 0) {
					Reflect.apply(nativeMethod, this, []);
					return;
				}
				if (len === 1) {
					const rw = rewriteChildForContainer(parent, nodes[0]!);
					const snap = typeof rw === 'string' ? null : snapshotInserted(rw);
					Reflect.apply(nativeMethod, this, [rw]);
					if (rw && typeof rw !== 'string') finishInserted(rw, snap!);
					return;
				}
				const snapshots = new Array<Element[] | null>(len);
				const mapped = new Array<Node | string>(len);
				for (let i = 0; i < len; i++) {
					const rw = rewriteChildForContainer(parent, nodes[i]!);
					snapshots[i] = typeof rw === 'string' ? null : snapshotInserted(rw);
					mapped[i] = rw;
				}
				Reflect.apply(nativeMethod, this, mapped);
				for (let i = 0; i < len; i++) {
					const n = mapped[i];
					if (n && typeof n !== 'string') finishInserted(n, snapshots[i]!);
				}
			};
		}
	}

	const nativeInsertAdjEl = elProto.insertAdjacentElement;
	if (nativeInsertAdjEl) {
		elProto.insertAdjacentElement = function (
			where: InsertPosition,
			el: Element,
		) {
			const res = Reflect.apply(nativeInsertAdjEl, this, [
				where,
				el,
			]) as Element | null;
			if (res) hydrateSubtree(res, true);
			return res;
		};
	}

	const nativeInsertAdjText = elProto.insertAdjacentText;
	if (nativeInsertAdjText) {
		elProto.insertAdjacentText = function (
			where: InsertPosition,
			data: string,
		) {
			const w =
				where === 'beforebegin' ||
				where === 'afterend' ||
				where === 'afterbegin' ||
				where === 'beforeend'
					? where
					: String(where).toLowerCase();
			const container =
				w === 'beforebegin' || w === 'afterend' ? this.parentNode : this;
			const rw = rewriteChildForContainer(container, String(data ?? ''));
			return Reflect.apply(nativeInsertAdjText, this, [where, String(rw)]);
		};
	}

	// --- Range.prototype.createContextualFragment & DOMParser.prototype.parseFromString ---
	const rangeProto = win.Range?.prototype;
	if (rangeProto?.createContextualFragment) {
		const nativeCreateFrag = rangeProto.createContextualFragment;
		rangeProto.createContextualFragment = function (html: string) {
			const rewritten = host.rewriteHtmlFragment(
				String(html ?? ''),
				state.virtualUrl.href,
			);
			return Reflect.apply(nativeCreateFrag, this, [
				rewritten,
			]) as DocumentFragment;
		};
	}
	if (rangeProto?.insertNode) {
		const nativeRangeInsert = rangeProto.insertNode;
		rangeProto.insertNode = function (node: Node) {
			const rawContainer = this.commonAncestorContainer;
			const container =
				rawContainer?.nodeType === 3 ? rawContainer.parentNode : rawContainer;
			if (container && container.nodeType === 1) {
				rewriteChildForContainer(container, node);
			}
			const fragKids = snapshotInserted(node);
			Reflect.apply(nativeRangeInsert, this, [node]);
			finishInserted(node, fragKids);
		};
	}

	// --- setHTMLUnsafe & Document.parseHTMLUnsafe (modern HTML sinks) ---
	for (const proto of [elProto, shadowProto]) {
		if (!proto) continue;
		const nativeSetHtmlUnsafe = (proto as unknown as Record<string, Function>)
			.setHTMLUnsafe;
		if (typeof nativeSetHtmlUnsafe === 'function') {
			(proto as unknown as Record<string, unknown>).setHTMLUnsafe = function (
				this: Element | ShadowRoot,
				html: string,
			) {
				Reflect.apply(nativeSetHtmlUnsafe, this, [
					host.rewriteHtmlFragment(String(html ?? ''), state.virtualUrl.href),
				]);
				const connected =
					this.nodeType === 11
						? (this as ShadowRoot).host?.isConnected
						: (this as Element).isConnected;
				if (connected) hydrateSubtree(this, false);
			};
		}
	}
	const nativeParseHtmlUnsafe = (
		win.Document as unknown as { parseHTMLUnsafe?: (html: string) => Document }
	)?.parseHTMLUnsafe;
	if (typeof nativeParseHtmlUnsafe === 'function') {
		(
			win.Document as unknown as {
				parseHTMLUnsafe?: (html: string) => Document;
			}
		).parseHTMLUnsafe = function (html: string) {
			return Reflect.apply(nativeParseHtmlUnsafe, this, [
				host.rewriteHtmlFragment(String(html ?? ''), state.virtualUrl.href),
			]) as Document;
		};
	}

	const domParserProto = win.DOMParser?.prototype;
	if (domParserProto?.parseFromString) {
		const nativeParse = domParserProto.parseFromString;
		domParserProto.parseFromString = function (
			str: string,
			type: DOMParserSupportedType,
		) {
			if (type === 'text/html' || type === 'image/svg+xml') {
				const rewritten = host.rewriteHtmlFragment(
					String(str ?? ''),
					state.virtualUrl.href,
				);
				return Reflect.apply(nativeParse, this, [rewritten, type]) as Document;
			}
			return Reflect.apply(nativeParse, this, [str, type]) as Document;
		};
	}

	// --- document.open / write / writeln / close (split-chunk & script-order safe) ---
	const flushWrite = (targetDoc: Document, html: string, ln: boolean) => {
		if (!html) return;
		const rewritten = host.rewriteHtmlFragment(
			html,
			state.virtualUrl.href,
			true,
			state.pendingSyncScripts > 0,
		);
		Reflect.apply(ln ? nativeWriteln : nativeWrite, targetDoc, [rewritten]);
		if (rewritten.includes('data-d-') || /<iframe\b/i.test(rewritten)) {
			hydrateSubtree(targetDoc, true);
		}
	};

	docProto.open = function (this: Document, ...args: unknown[]) {
		if (args.length >= 3) {
			return win.open(args[0] as string, args[1] as string, args[2] as string);
		}
		state.writeBuf = '';
		const res = Reflect.apply(nativeOpen, this, args);
		state.attachClick();
		return res;
	} as typeof document.open;

	docProto.write = function (...args: string[]) {
		const n = args.length;
		let combined = state.writeBuf;
		if (n === 1) {
			const a0 = args[0];
			if (a0 !== null && a0 !== undefined) combined += a0;
		} else if (n > 1) {
			for (let i = 0; i < n; i++) {
				const a = args[i];
				if (a !== null && a !== undefined) combined += a;
			}
		}
		const [ready, hold] = splitIncompleteWrite(combined);
		state.writeBuf = hold;
		if (ready) flushWrite(this as Document, ready, false);
	};

	docProto.writeln = function (...args: string[]) {
		const n = args.length;
		let combined = state.writeBuf;
		if (n === 1) {
			const a0 = args[0];
			if (a0 !== null && a0 !== undefined) combined += a0;
		} else if (n > 1) {
			for (let i = 0; i < n; i++) {
				const a = args[i];
				if (a !== null && a !== undefined) combined += a;
			}
		}
		combined += '\n';
		const [ready, hold] = splitIncompleteWrite(combined);
		state.writeBuf = hold;
		if (ready) flushWrite(this as Document, ready, false);
	};

	docProto.close = function () {
		if (state.writeBuf) {
			const tail = state.writeBuf;
			state.writeBuf = '';
			flushWrite(this as Document, tail, false);
		}
		return Reflect.apply(nativeClose, this, []);
	};

	// --- innerHTML / outerHTML / insertAdjacentHTML / ShadowRoot.innerHTML ---
	const innerHtmlDesc = Reflect.getOwnPropertyDescriptor(elProto, 'innerHTML');
	if (innerHtmlDesc?.set) {
		const nativeInnerSet = innerHtmlDesc.set;
		Reflect.defineProperty(elProto, 'innerHTML', {
			...innerHtmlDesc,
			set(v: string) {
				const raw = String(v ?? '');
				const tag = (this as Element).tagName;
				if (tag === 'STYLE') {
					Reflect.apply(nativeInnerSet, this, [
						rewriteStyleCss(raw, this as HTMLStyleElement),
					]);
					return;
				}
				if (tag === 'SCRIPT') {
					const scriptEl = this as HTMLScriptElement;
					Reflect.apply(nativeInnerSet, this, [
						isJsScriptType(scriptEl.type)
							? host.rewriteScript(
									raw,
									state.virtualUrl.href,
									scriptEl.type === 'module',
								)
							: raw,
					]);
					return;
				}
				Reflect.apply(nativeInnerSet, this, [
					host.rewriteHtmlFragment(raw, state.virtualUrl.href),
				]);
				if ((this as Element).isConnected) {
					hydrateSubtree(this as Element, false);
				}
			},
		});
	}

	if (shadowProto) {
		const shInnerDesc = Reflect.getOwnPropertyDescriptor(
			shadowProto,
			'innerHTML',
		);
		if (shInnerDesc?.set) {
			const nativeShInnerSet = shInnerDesc.set;
			Reflect.defineProperty(shadowProto, 'innerHTML', {
				...shInnerDesc,
				set(v: string) {
					Reflect.apply(nativeShInnerSet, this, [
						host.rewriteHtmlFragment(String(v ?? ''), state.virtualUrl.href),
					]);
					if ((this as ShadowRoot).host?.isConnected) {
						hydrateSubtree(this as ShadowRoot, false);
					}
				},
			});
		}
	}

	const outerHtmlDesc = Reflect.getOwnPropertyDescriptor(elProto, 'outerHTML');
	if (outerHtmlDesc?.set) {
		const nativeOuterSet = outerHtmlDesc.set;
		Reflect.defineProperty(elProto, 'outerHTML', {
			...outerHtmlDesc,
			set(v: string) {
				const parent = (this as Element).parentElement;
				Reflect.apply(nativeOuterSet, this, [
					host.rewriteHtmlFragment(String(v ?? ''), state.virtualUrl.href),
				]);
				if (parent?.isConnected) hydrateSubtree(parent, false);
			},
		});
	}

	const nativeInsertAdj = elProto.insertAdjacentHTML;
	if (nativeInsertAdj) {
		elProto.insertAdjacentHTML = function (
			position: InsertPosition,
			text: string,
		) {
			Reflect.apply(nativeInsertAdj, this, [
				position,
				host.rewriteHtmlFragment(String(text ?? ''), state.virtualUrl.href),
			]);
			const target =
				position === 'beforebegin' || position === 'afterend'
					? ((this as Element).parentElement ?? (this as Element))
					: (this as Element);
			if (target.isConnected) hydrateSubtree(target, false);
		};
	}

	// --- Unified Attribute Encoding / Decoding (setAttribute, *NS, toggleAttribute, Attr) ---
	const handleSetAttr = (
		el: Element,
		ns: string | null,
		name: string,
		valStr: string,
	): { handled: boolean; nextName: string; nextVal: string } => {
		let lower: string;
		switch (name) {
			case 'src':
			case 'href':
			case 'srcdoc':
			case 'srcset':
			case 'poster':
			case 'rel':
			case 'name':
			case 'class':
			case 'id':
			case 'style':
			case 'for':
			case 'http-equiv':
			case 'xlink:href':
				lower = name;
				break;
			default:
				lower = name.toLowerCase();
				break;
		}
		const tag = el.tagName;
		if (ns === null || ns === '') {
			if (lower === 'src') {
				if (tag === 'IMG' && isExternalUrl(valStr)) {
					loadDirectImg(el as HTMLImageElement, valStr);
					return { handled: true, nextName: name, nextVal: valStr };
				}
				if (
					(tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') &&
					isExternalUrl(valStr)
				) {
					loadDirectMedia(el, valStr);
					return { handled: true, nextName: name, nextVal: valStr };
				}
				if (tag === 'SCRIPT' && isExternalUrl(valStr)) {
					const scriptEl = el as HTMLScriptElement;
					const resolved = resolveUrl(valStr);
					pendingScriptSrc.set(scriptEl, resolved);
					if (el.isConnected && isJsScriptType(scriptEl.type)) {
						runExternalScript(scriptEl, resolved, scriptEl.type === 'module');
					}
					return { handled: true, nextName: name, nextVal: valStr };
				}
				if (tag === 'IFRAME') {
					const f = el as HTMLIFrameElement;
					const trimmed = valStr.trim();
					if (isJavascriptScheme(trimmed)) {
						pendingFrameSrc.set(f, valStr);
						if (f.isConnected) mountJsIframeSrc(f, trimmed);
						return { handled: true, nextName: name, nextVal: valStr };
					}
					if (isExternalUrl(valStr)) {
						const resolved = resolveUrl(valStr);
						pendingFrameSrc.set(f, resolved);
						if (f.isConnected) {
							mountedFrameSrc.set(f, resolved);
							void host.mountChild(
								f,
								resolved,
								state.topWin,
								state.frame,
								state.signal,
							);
						}
						return { handled: true, nextName: name, nextVal: valStr };
					}
					if (
						(!trimmed || isAboutBlank(trimmed)) &&
						!pendingFrameSrc.has(f) &&
						!mountedFrameSrc.has(f)
					) {
						if (f.isConnected) ensureBlankShim(f);
						return { handled: true, nextName: name, nextVal: valStr };
					}
				}
			} else if (lower === 'srcset' && (tag === 'IMG' || tag === 'SOURCE')) {
				loadDirectSrcset(el, valStr);
				return { handled: true, nextName: name, nextVal: valStr };
			} else if (
				lower === 'poster' &&
				tag === 'VIDEO' &&
				isExternalUrl(valStr)
			) {
				loadDirectPoster(el as HTMLVideoElement, valStr);
				return { handled: true, nextName: name, nextVal: valStr };
			} else if (lower === 'href' && tag === 'LINK' && isExternalUrl(valStr)) {
				const resolved = resolveUrl(valStr);
				pendingLinkHref.set(el as HTMLLinkElement, resolved);
				if (el.isConnected && isStylesheetRel((el as HTMLLinkElement).rel)) {
					loadDirectStylesheet(el as HTMLLinkElement, resolved);
				}
				return { handled: true, nextName: name, nextVal: valStr };
			} else if (lower === 'rel' && tag === 'LINK') {
				if (el.isConnected && isStylesheetRel(valStr)) {
					const href = pendingLinkHref.get(el as HTMLLinkElement);
					if (href) loadDirectStylesheet(el as HTMLLinkElement, href);
				}
			} else if (lower === 'srcdoc' && tag === 'IFRAME') {
				const f = el as HTMLIFrameElement;
				pendingFrameSrcdoc.set(f, valStr);
				if (f.isConnected) {
					mountedSrcdoc.set(f, valStr);
					void host.mountSrcdocChild(
						f,
						valStr,
						state.virtualUrl,
						state.topWin,
						state.frame,
						state.signal,
					);
				}
				return { handled: true, nextName: name, nextVal: valStr };
			} else if (lower === 'style') {
				const { value, missing } = host.rewriteInlineStyle(
					valStr,
					state.virtualUrl.href,
				);
				if (missing.length) {
					void Promise.all(
						missing.map((u) =>
							host.fetchBlobUrl(u, state.signal).catch(() => ''),
						),
					).then(() => {
						if (state.signal.aborted) return;
						const { value: next } = host.rewriteInlineStyle(
							valStr,
							state.virtualUrl.href,
						);
						try {
							Reflect.apply(nativeSetAttr, el, ['style', next]);
						} catch {
							// ignore
						}
					});
				}
				return { handled: false, nextName: name, nextVal: value };
			} else if (
				lower.length > 2 &&
				lower.charCodeAt(0) === 111 &&
				lower.charCodeAt(1) === 110
			) {
				return {
					handled: false,
					nextName: name,
					nextVal: host.rewriteScript(valStr, state.virtualUrl.href, false),
				};
			} else if (lower === 'http-equiv' && tag === 'META') {
				if (isBlockedHttpEquiv(valStr)) {
					return { handled: true, nextName: name, nextVal: valStr };
				}
			} else if (lower === 'name' && isObfuscatedNameTag(tag)) {
				host.rawIframeNames.set(el as HTMLIFrameElement, valStr);
				if (key) {
					const encoded = isSafeFramePayload(valStr)
						? shortSafeFrameToken(valStr, key)
						: obfuscateId(valStr, key);
					return { handled: false, nextName: name, nextVal: encoded };
				}
				return { handled: false, nextName: name, nextVal: valStr };
			}
		}

		// SVG <image href / xlink:href> external URL or #id
		if (
			(lower === 'href' || lower === 'xlink:href' || ns === XLINK_NS) &&
			el.namespaceURI === SVG_NS
		) {
			if ((tag === 'image' || tag === 'feImage') && isExternalUrl(valStr)) {
				loadDirectSvgImage(el, valStr);
				return { handled: true, nextName: name, nextVal: valStr };
			}
			if (key && valStr.length > 1 && valStr[0] === '#') {
				return {
					handled: false,
					nextName: name,
					nextVal: `#${obfuscateId(valStr.slice(1), key)}`,
				};
			}
		}

		if (key && (ns === null || ns === '')) {
			if (lower === 'for' && tag === 'OUTPUT') {
				return {
					handled: false,
					nextName: name,
					nextVal: obfuscateClassList(valStr, key),
				};
			}
			if (lower === 'id' || lower === 'slot' || isSingleIdrefAttr(lower)) {
				return {
					handled: false,
					nextName: name,
					nextVal: obfuscateId(valStr, key),
				};
			}
			if (lower === 'class' || lower === 'part' || isListIdrefAttr(lower)) {
				return {
					handled: false,
					nextName: name,
					nextVal: obfuscateClassList(valStr, key),
				};
			}
			if (isSvgUrlAttr(lower) && valStr.includes('#')) {
				return {
					handled: false,
					nextName: name,
					nextVal: transformSvgUrlAttr(valStr, key, true),
				};
			}
			if (isDataAttr(lower) && !isInternalAttr(lower)) {
				return {
					handled: false,
					nextName: obfuscateAttrName(lower, key, ''),
					nextVal: valStr,
				};
			}
		}

		return { handled: false, nextName: name, nextVal: valStr };
	};

	const decodeAttrValue = (el: Element, lower: string, raw: string): string => {
		if (!key) return raw;
		if (lower === 'for' && el.tagName === 'OUTPUT') {
			return deobfuscateClassList(raw, key);
		}
		if (lower === 'id' || lower === 'slot' || isSingleIdrefAttr(lower)) {
			return deobfuscateId(raw, key);
		}
		if (lower === 'name' && isObfuscatedNameTag(el.tagName)) {
			return deobfuscateId(raw, key);
		}
		if (lower === 'class' || lower === 'part' || isListIdrefAttr(lower)) {
			return deobfuscateClassList(raw, key);
		}
		if (
			(lower === 'href' || lower === 'xlink:href') &&
			el.namespaceURI === SVG_NS &&
			raw.length > 1 &&
			raw[0] === '#'
		) {
			return `#${deobfuscateId(raw.slice(1), key)}`;
		}
		if (isSvgUrlAttr(lower) && raw.includes('#')) {
			return transformSvgUrlAttr(raw, key, false);
		}
		return raw;
	};

	elProto.setAttribute = function (name: string, value: string) {
		const { handled, nextName, nextVal } = handleSetAttr(
			this,
			null,
			String(name),
			String(value),
		);
		if (handled) return;
		return Reflect.apply(nativeSetAttr, this, [nextName, nextVal]);
	};

	elProto.setAttributeNS = function (
		ns: string | null,
		name: string,
		value: string,
	) {
		const { handled, nextName, nextVal } = handleSetAttr(
			this,
			ns,
			String(name),
			String(value),
		);
		if (handled) return;
		return Reflect.apply(nativeSetAttrNS, this, [ns, nextName, nextVal]);
	};

	elProto.getAttribute = function (name: string) {
		const strName = typeof name === 'string' ? name : String(name);
		const nLen = strName.length;
		let lower: string | null = null;
		if (nLen === 3 || nLen === 4 || nLen === 6) {
			const tag = this.tagName;
			if (nLen === 3) {
				if (
					(tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'IMG') &&
					(strName === 'src' || (lower = strName.toLowerCase()) === 'src')
				) {
					if (tag === 'SCRIPT') {
						const p = pendingScriptSrc.get(this as HTMLScriptElement);
						if (p !== undefined) return p;
						const cs = Reflect.apply(nativeGetAttr, this, [
							ATTR_SCRIPT_CURSRC,
						]) as string | null;
						if (cs !== null) return cs;
					} else if (tag === 'IFRAME') {
						const p = pendingFrameSrc.get(this as HTMLIFrameElement);
						if (p !== undefined) return p;
					} else {
						const p = virtualImgSrc.get(this as HTMLImageElement);
						if (p !== undefined) return p;
					}
				}
			} else if (nLen === 4) {
				if (
					tag === 'LINK' &&
					(strName === 'href' || (lower = strName.toLowerCase()) === 'href')
				) {
					const p = pendingLinkHref.get(this as HTMLLinkElement);
					if (p !== undefined) return p;
				} else if (
					isObfuscatedNameTag(tag) &&
					(strName === 'name' || (lower ??= strName.toLowerCase()) === 'name')
				) {
					const stored = host.rawIframeNames.get(this as HTMLIFrameElement);
					if (stored !== undefined) return stored;
				}
			} else if (
				tag === 'IFRAME' &&
				(strName === 'srcdoc' || (lower = strName.toLowerCase()) === 'srcdoc')
			) {
				const p = pendingFrameSrcdoc.get(this as HTMLIFrameElement);
				if (p !== undefined) return p;
			}
		}
		if (key) {
			if (lower === null) lower = strName.toLowerCase();
			if (isDataAttr(lower) && !isInternalAttr(lower)) {
				const obf = Reflect.apply(nativeGetAttr, this, [
					obfuscateAttrName(lower, key, ''),
				]) as string | null;
				if (obf !== null) return obf;
			}
		}
		const raw = Reflect.apply(nativeGetAttr, this, [name]) as string | null;
		if (raw === null) return null;
		if (lower === null) lower = strName.toLowerCase();
		return decodeAttrValue(this, lower, raw);
	};

	elProto.getAttributeNS = function (ns: string | null, localName: string) {
		let lower: string | null = null;
		let strName: string | null = null;
		if (key && (ns === null || ns === '')) {
			strName = typeof localName === 'string' ? localName : String(localName);
			if (
				strName.length >= 5 &&
				(strName.charCodeAt(0) | 32) === 100 &&
				strName.charCodeAt(4) === 45
			) {
				lower = strName.toLowerCase();
				if (isDataAttr(lower) && !isInternalAttr(lower)) {
					const obf = Reflect.apply(nativeGetAttrNS, this, [
						ns,
						obfuscateAttrName(lower, key, ''),
					]) as string | null;
					if (obf !== null) return obf;
				}
			}
		}
		const raw = Reflect.apply(nativeGetAttrNS, this, [ns, localName]) as
			string | null;
		if (raw === null) return null;
		if (lower === null) {
			if (strName === null) {
				strName = typeof localName === 'string' ? localName : String(localName);
			}
			lower = strName.toLowerCase();
		}
		return decodeAttrValue(this, lower, raw);
	};

	elProto.removeAttribute = function (name: string) {
		const raw = typeof name === 'string' ? name : String(name);
		const len = raw.length;
		if (len === 3 || len === 4 || len === 6) {
			const c0 = raw.charCodeAt(0) | 32;
			if (c0 === 115 || c0 === 110 || c0 === 104) {
				const lower =
					raw === 'src' || raw === 'name' || raw === 'href' || raw === 'srcdoc'
						? raw
						: raw.toLowerCase();
				const tag = this.tagName;
				if (lower === 'name' && isObfuscatedNameTag(tag)) {
					host.rawIframeNames.delete(this as HTMLIFrameElement);
				} else if (lower === 'src') {
					if (tag === 'IMG') virtualImgSrc.delete(this as HTMLImageElement);
					else if (tag === 'SCRIPT') {
						pendingScriptSrc.delete(this as HTMLScriptElement);
						Reflect.apply(nativeRemoveAttr, this, [ATTR_SCRIPT_CURSRC]);
					} else if (tag === 'IFRAME') {
						pendingFrameSrc.delete(this as HTMLIFrameElement);
					}
				} else if (lower === 'href' && tag === 'LINK') {
					pendingLinkHref.delete(this as HTMLLinkElement);
				} else if (lower === 'srcdoc' && tag === 'IFRAME') {
					pendingFrameSrcdoc.delete(this as HTMLIFrameElement);
				}
			}
		}
		if (
			key &&
			len >= 5 &&
			(raw.charCodeAt(0) | 32) === 100 &&
			raw.charCodeAt(4) === 45
		) {
			const lower = raw.toLowerCase();
			if (isDataAttr(lower) && !isInternalAttr(lower)) {
				Reflect.apply(nativeRemoveAttr, this, [
					obfuscateAttrName(lower, key, ''),
				]);
			}
		}
		return Reflect.apply(nativeRemoveAttr, this, [name]);
	};

	elProto.removeAttributeNS = function (ns: string | null, localName: string) {
		if (ns === null || ns === '') {
			const raw = typeof localName === 'string' ? localName : String(localName);
			const len = raw.length;
			if (len === 3 || len === 4 || len === 6) {
				const c0 = raw.charCodeAt(0) | 32;
				if (c0 === 115 || c0 === 110 || c0 === 104) {
					const lower =
						raw === 'src' ||
						raw === 'name' ||
						raw === 'href' ||
						raw === 'srcdoc'
							? raw
							: raw.toLowerCase();
					const tag = this.tagName;
					if (lower === 'name' && isObfuscatedNameTag(tag)) {
						host.rawIframeNames.delete(this as HTMLIFrameElement);
					} else if (lower === 'src') {
						if (tag === 'IMG') virtualImgSrc.delete(this as HTMLImageElement);
						else if (tag === 'SCRIPT') {
							pendingScriptSrc.delete(this as HTMLScriptElement);
							Reflect.apply(nativeRemoveAttr, this, [ATTR_SCRIPT_CURSRC]);
						} else if (tag === 'IFRAME') {
							pendingFrameSrc.delete(this as HTMLIFrameElement);
						}
					} else if (lower === 'href' && tag === 'LINK') {
						pendingLinkHref.delete(this as HTMLLinkElement);
					} else if (lower === 'srcdoc' && tag === 'IFRAME') {
						pendingFrameSrcdoc.delete(this as HTMLIFrameElement);
					}
				}
			}
			if (
				key &&
				len >= 5 &&
				(raw.charCodeAt(0) | 32) === 100 &&
				raw.charCodeAt(4) === 45
			) {
				const lower = raw.toLowerCase();
				if (isDataAttr(lower) && !isInternalAttr(lower)) {
					Reflect.apply(nativeRemoveAttrNS, this, [
						ns,
						obfuscateAttrName(lower, key, ''),
					]);
				}
			}
		}
		return Reflect.apply(nativeRemoveAttrNS, this, [ns, localName]);
	};

	elProto.getAttributeNames = function () {
		const names = Reflect.apply(nativeGetAttrNames, this, []) as string[];
		const out: string[] = [];
		for (let i = 0; i < names.length; i++) {
			const n = names[i]!;
			if (isInternalAttr(n)) continue;
			out.push(key ? deobfuscateAttrName(n, key) : n);
		}
		return out;
	};

	// --- Full DOM obfuscation hooks (when obfuscateKey is active) ---
	if (key) {
		elProto.hasAttribute = function (name: string) {
			const raw = String(name);
			if (
				raw.length >= 5 &&
				(raw.charCodeAt(0) | 32) === 100 &&
				raw.charCodeAt(4) === 45
			) {
				const lower = raw.toLowerCase();
				if (isDataAttr(lower) && !isInternalAttr(lower)) {
					if (
						Reflect.apply(nativeHasAttr, this, [
							obfuscateAttrName(lower, key, ''),
						])
					) {
						return true;
					}
				}
			}
			return Reflect.apply(nativeHasAttr, this, [name]) as boolean;
		};

		elProto.hasAttributeNS = function (ns: string | null, localName: string) {
			if (ns === null || ns === '') {
				const raw = String(localName);
				if (
					raw.length >= 5 &&
					(raw.charCodeAt(0) | 32) === 100 &&
					raw.charCodeAt(4) === 45
				) {
					const lower = raw.toLowerCase();
					if (isDataAttr(lower) && !isInternalAttr(lower)) {
						if (
							Reflect.apply(nativeHasAttrNS, this, [
								ns,
								obfuscateAttrName(lower, key, ''),
							])
						) {
							return true;
						}
					}
				}
			}
			return Reflect.apply(nativeHasAttrNS, this, [ns, localName]) as boolean;
		};

		const nativeToggleAttr = elProto.toggleAttribute;
		if (nativeToggleAttr) {
			elProto.toggleAttribute = function (name: string, force?: boolean) {
				const lower = String(name).toLowerCase();
				const mapped =
					isDataAttr(lower) && !isInternalAttr(lower)
						? obfuscateAttrName(lower, key, '')
						: name;
				return force === undefined
					? (Reflect.apply(nativeToggleAttr, this, [mapped]) as boolean)
					: (Reflect.apply(nativeToggleAttr, this, [mapped, force]) as boolean);
			};
		}

		// Attr.prototype.value & setAttributeNode
		const attrProto = win.Attr?.prototype;
		const attrValDesc = attrProto
			? Reflect.getOwnPropertyDescriptor(attrProto, 'value')
			: undefined;
		if (attrProto && attrValDesc?.get && attrValDesc.set) {
			const nativeAttrGet = attrValDesc.get;
			const nativeAttrSet = attrValDesc.set;
			Reflect.defineProperty(attrProto, 'value', {
				...attrValDesc,
				get() {
					const attr = this as Attr;
					const raw = String(Reflect.apply(nativeAttrGet, attr, []));
					const owner = attr.ownerElement;
					if (!owner) return raw;
					return decodeAttrValue(owner, attr.name.toLowerCase(), raw);
				},
				set(v: string) {
					const attr = this as Attr;
					const owner = attr.ownerElement;
					const str = String(v ?? '');
					if (owner) {
						const { handled, nextVal } = handleSetAttr(
							owner,
							null,
							attr.name,
							str,
						);
						if (handled) return;
						Reflect.apply(nativeAttrSet, attr, [nextVal]);
						return;
					}
					Reflect.apply(nativeAttrSet, attr, [str]);
				},
			});
		}

		const nativeSetAttrNode = elProto.setAttributeNode;
		if (nativeSetAttrNode) {
			elProto.setAttributeNode = function (attr: Attr) {
				const { handled, nextName, nextVal } = handleSetAttr(
					this,
					null,
					attr.name,
					attr.value,
				);
				if (handled) return null;
				if (nextName !== attr.name || nextVal !== attr.value) {
					Reflect.apply(nativeSetAttr, this, [nextName, nextVal]);
					return null;
				}
				return Reflect.apply(nativeSetAttrNode, this, [attr]) as Attr | null;
			};
		}
		const nativeSetAttrNodeNS = elProto.setAttributeNodeNS;
		if (nativeSetAttrNodeNS) {
			elProto.setAttributeNodeNS = function (attr: Attr) {
				const { handled, nextName, nextVal } = handleSetAttr(
					this,
					attr.namespaceURI,
					attr.name,
					attr.value,
				);
				if (handled) return null;
				if (nextName !== attr.name || nextVal !== attr.value) {
					if (attr.namespaceURI) {
						Reflect.apply(nativeSetAttrNS, this, [
							attr.namespaceURI,
							nextName,
							nextVal,
						]);
					} else {
						Reflect.apply(nativeSetAttr, this, [nextName, nextVal]);
					}
					return null;
				}
				return Reflect.apply(nativeSetAttrNodeNS, this, [attr]) as Attr | null;
			};
		}

		// id, className, label.htmlFor properties
		const idDesc = Reflect.getOwnPropertyDescriptor(elProto, 'id');
		if (idDesc?.get && idDesc.set) {
			Reflect.defineProperty(elProto, 'id', {
				...idDesc,
				get() {
					return deobfuscateId(
						String(Reflect.apply(idDesc.get!, this, [])),
						key,
					);
				},
				set(v: string) {
					Reflect.apply(idDesc.set!, this, [obfuscateId(String(v ?? ''), key)]);
				},
			});
		}

		const clsDesc = Reflect.getOwnPropertyDescriptor(elProto, 'className');
		if (clsDesc?.get && clsDesc.set) {
			Reflect.defineProperty(elProto, 'className', {
				...clsDesc,
				get() {
					const val = Reflect.apply(clsDesc.get!, this, []);
					return typeof val === 'string' ? deobfuscateClassList(val, key) : val;
				},
				set(v: string) {
					Reflect.apply(clsDesc.set!, this, [
						obfuscateClassList(String(v ?? ''), key),
					]);
				},
			});
		}

		// SVGElement.prototype.className (SVGAnimatedString)
		const svgProto = win.SVGElement?.prototype;
		const svgClsDesc = svgProto
			? Reflect.getOwnPropertyDescriptor(svgProto, 'className')
			: undefined;
		if (svgProto && svgClsDesc?.get) {
			const nativeSvgClsGet = svgClsDesc.get;
			const svgClsCache = new WeakMap<SVGAnimatedString, SVGAnimatedString>();
			Reflect.defineProperty(svgProto, 'className', {
				...svgClsDesc,
				get() {
					const raw = Reflect.apply(
						nativeSvgClsGet,
						this,
						[],
					) as SVGAnimatedString;
					if (!raw || typeof raw !== 'object') return raw;
					const cached = svgClsCache.get(raw);
					if (cached) return cached;
					const proxy = new Proxy(raw, {
						get(target, prop) {
							if (prop === 'baseVal' || prop === 'animVal') {
								return deobfuscateClassList(String(target[prop] ?? ''), key);
							}
							const v = Reflect.get(target, prop, target);
							return typeof v === 'function' ? v.bind(target) : v;
						},
						set(target, prop, value) {
							if (prop === 'baseVal') {
								target.baseVal = obfuscateClassList(String(value ?? ''), key);
								return true;
							}
							return Reflect.set(target, prop, value, target);
						},
					});
					svgClsCache.set(raw, proxy);
					return proxy;
				},
			});
		}

		const slotDesc = Reflect.getOwnPropertyDescriptor(elProto, 'slot');
		if (slotDesc?.get && slotDesc.set) {
			Reflect.defineProperty(elProto, 'slot', {
				...slotDesc,
				get() {
					return deobfuscateId(
						String(Reflect.apply(slotDesc.get!, this, [])),
						key,
					);
				},
				set(v: string) {
					Reflect.apply(slotDesc.set!, this, [
						obfuscateId(String(v ?? ''), key),
					]);
				},
			});
		}

		const htmlForDesc = win.HTMLLabelElement?.prototype
			? Reflect.getOwnPropertyDescriptor(
					win.HTMLLabelElement.prototype,
					'htmlFor',
				)
			: undefined;
		if (htmlForDesc?.get && htmlForDesc.set) {
			Reflect.defineProperty(win.HTMLLabelElement.prototype, 'htmlFor', {
				...htmlForDesc,
				get() {
					return deobfuscateId(
						String(Reflect.apply(htmlForDesc.get!, this, [])),
						key,
					);
				},
				set(v: string) {
					Reflect.apply(htmlForDesc.set!, this, [
						obfuscateId(String(v ?? ''), key),
					]);
				},
			});
		}

		const obfTok = (raw: string): string =>
			!raw || /[\t\n\f\r ]/.test(raw) ? raw : obfuscateToken(raw, key);
		// DOMTokenList Proxy helper for classList, part, and output.htmlFor
		const wrapTokenList = (proto: object | undefined, propName: string) => {
			if (!proto) return;
			const desc = Reflect.getOwnPropertyDescriptor(proto, propName);
			if (!desc?.get) return;
			const nativeGet = desc.get;
			const cache = new WeakMap<Element, DOMTokenList>();
			Reflect.defineProperty(proto, propName, {
				...desc,
				get() {
					const el = this as Element;
					const cached = cache.get(el);
					if (cached) return cached;
					const native = Reflect.apply(nativeGet, el, []) as DOMTokenList;
					const proxy = new Proxy(native, {
						get(target, prop) {
							if (prop === 'add') {
								return (...tokens: string[]) => {
									const len = tokens.length;
									if (len === 0) return;
									if (len === 1) {
										target.add(obfTok(String(tokens[0])));
										return;
									}
									const mapped = new Array<string>(len);
									for (let i = 0; i < len; i++) {
										mapped[i] = obfTok(String(tokens[i]));
									}
									target.add(...mapped);
								};
							}
							if (prop === 'remove') {
								return (...tokens: string[]) => {
									const len = tokens.length;
									if (len === 0) return;
									if (len === 1) {
										target.remove(obfTok(String(tokens[0])));
										return;
									}
									const mapped = new Array<string>(len);
									for (let i = 0; i < len; i++) {
										mapped[i] = obfTok(String(tokens[i]));
									}
									target.remove(...mapped);
								};
							}
							if (prop === 'toggle') {
								return (token: string, force?: boolean) =>
									force === undefined
										? target.toggle(obfTok(String(token)))
										: target.toggle(obfTok(String(token)), force);
							}
							if (prop === 'contains') {
								return (token: string) =>
									target.contains(obfTok(String(token)));
							}
							if (prop === 'replace') {
								return (oldTok: string, newTok: string) =>
									target.replace(
										obfTok(String(oldTok)),
										obfTok(String(newTok)),
									);
							}
							if (prop === 'item') {
								return (idx: number) => {
									const v = target.item(idx);
									return v !== null ? deobfuscateId(v, key) : null;
								};
							}
							if (prop === 'value' || prop === 'toString') {
								const fn = () => deobfuscateClassList(target.value, key);
								return prop === 'value' ? fn() : fn;
							}
							if (prop === 'forEach') {
								return (
									cb: (val: string, idx: number, list: DOMTokenList) => void,
									thisArg?: unknown,
								) => {
									for (let i = 0; i < target.length; i++) {
										cb.call(thisArg, deobfuscateId(target[i]!, key), i, proxy);
									}
								};
							}
							if (prop === Symbol.iterator || prop === 'values') {
								return function* () {
									for (let i = 0; i < target.length; i++) {
										yield deobfuscateId(target[i]!, key);
									}
								};
							}
							if (prop === 'entries') {
								return function* () {
									for (let i = 0; i < target.length; i++) {
										yield [i, deobfuscateId(target[i]!, key)] as [
											number,
											string,
										];
									}
								};
							}
							if (typeof prop === 'string' && isAsciiDigits(prop)) {
								const v = target[Number(prop)];
								return v !== undefined ? deobfuscateId(v, key) : undefined;
							}
							const val = Reflect.get(target, prop, target);
							return typeof val === 'function' ? val.bind(target) : val;
						},
						set(target, prop, value) {
							if (prop === 'value') {
								target.value = obfuscateClassList(String(value ?? ''), key);
								return true;
							}
							return Reflect.set(target, prop, value, target);
						},
					});
					cache.set(el, proxy);
					return proxy;
				},
			});
		};

		wrapTokenList(elProto, 'classList');
		wrapTokenList(elProto, 'part');
		wrapTokenList(win.HTMLOutputElement?.prototype, 'htmlFor');

		// dataset Proxy (HTMLElement + SVGElement + MathMLElement)
		const datasetCache = new WeakMap<Element, DOMStringMap>();
		const makeDatasetProxy = (el: Element): DOMStringMap => {
			const cached = datasetCache.get(el);
			if (cached) return cached;
			const targetObj: Record<string, string | undefined> = {};
			const proxy = new Proxy(targetObj, {
				get(_t, prop) {
					if (typeof prop !== 'string') return undefined;
					const attr = camelToDataAttr(prop);
					const obf = Reflect.apply(nativeGetAttr, el, [
						obfuscateAttrName(attr, key, ''),
					]) as string | null;
					if (obf !== null) return obf;
					const raw = Reflect.apply(nativeGetAttr, el, [attr]) as string | null;
					return raw !== null ? raw : undefined;
				},
				set(_t, prop, value) {
					if (typeof prop !== 'string') return false;
					const attr = camelToDataAttr(prop);
					Reflect.apply(nativeSetAttr, el, [
						obfuscateAttrName(attr, key, ''),
						String(value),
					]);
					return true;
				},
				deleteProperty(_t, prop) {
					if (typeof prop !== 'string') return false;
					const attr = camelToDataAttr(prop);
					Reflect.apply(nativeRemoveAttr, el, [
						obfuscateAttrName(attr, key, ''),
					]);
					Reflect.apply(nativeRemoveAttr, el, [attr]);
					return true;
				},
				has(_t, prop) {
					if (typeof prop !== 'string') return false;
					const attr = camelToDataAttr(prop);
					return Boolean(
						Reflect.apply(nativeHasAttr, el, [
							obfuscateAttrName(attr, key, ''),
						]) || Reflect.apply(nativeHasAttr, el, [attr]),
					);
				},
				ownKeys() {
					const names = Reflect.apply(nativeGetAttrNames, el, []) as string[];
					const keys: string[] = [];
					for (let i = 0; i < names.length; i++) {
						const n = names[i]!;
						if (isInternalAttr(n)) continue;
						const decoded = deobfuscateAttrName(n, key);
						if (decoded.startsWith('data-')) {
							keys.push(dataAttrToCamel(decoded));
						}
					}
					return keys;
				},
				getOwnPropertyDescriptor(_t, prop) {
					if (typeof prop !== 'string') return undefined;
					const attr = camelToDataAttr(prop);
					const val =
						(Reflect.apply(nativeGetAttr, el, [
							obfuscateAttrName(attr, key, ''),
						]) as string | null) ??
						(Reflect.apply(nativeGetAttr, el, [attr]) as string | null);
					if (val === null) return undefined;
					return {
						configurable: true,
						enumerable: true,
						writable: true,
						value: val,
					};
				},
			}) as unknown as DOMStringMap;
			datasetCache.set(el, proxy);
			return proxy;
		};

		for (const proto of [
			win.HTMLElement?.prototype,
			win.SVGElement?.prototype,
			win.MathMLElement?.prototype,
		]) {
			if (!proto) continue;
			const dsDesc = Reflect.getOwnPropertyDescriptor(proto, 'dataset');
			if (dsDesc?.configurable !== false) {
				Reflect.defineProperty(proto, 'dataset', {
					configurable: true,
					enumerable: true,
					get() {
						return makeDatasetProxy(this as Element);
					},
				});
			}
		}

		// --- Dynamic attribute selector helpers (`[id^="..."]`, `[class*="..."]`, etc.) ---
		const elementPassesFilters = (
			el: Element,
			filters: DynamicAttrFilter[],
		): boolean => {
			for (let i = 0; i < filters.length; i++) {
				const f = filters[i]!;
				let val: string | null;
				if (f.attr === 'name' && isObfuscatedNameTag(el.tagName)) {
					val =
						host.rawIframeNames.get(el as HTMLIFrameElement) ??
						((Reflect.apply(nativeGetAttr, el, ['name']) as string | null) !==
						null
							? deobfuscateId(
									Reflect.apply(nativeGetAttr, el, ['name']) as string,
									key,
								)
							: null);
				} else {
					const raw = Reflect.apply(nativeGetAttr, el, [f.attr]) as
						string | null;
					if (raw === null) return false;
					val =
						f.attr === 'class'
							? deobfuscateClassList(raw, key)
							: f.attr === 'id'
								? deobfuscateId(raw, key)
								: raw;
				}
				if (val === null || !matchDynamicFilter(val, f)) return false;
			}
			return true;
		};

		// getElementById on Document, DocumentFragment, ShadowRoot
		for (const proto of [docProto, fragProto, shadowProto]) {
			if (!proto) continue;
			const nativeById = (
				proto as { getElementById?: (id: string) => Element | null }
			).getElementById;
			if (!nativeById) continue;
			(
				proto as { getElementById?: (id: string) => Element | null }
			).getElementById = function (id: string) {
				const raw = String(id);
				if (!raw) return null;
				return (
					Reflect.apply(nativeById, this, [obfuscateId(raw, key)]) ??
					Reflect.apply(nativeById, this, [raw])
				);
			};
		}

		// getElementsByName with fallback for unobfuscated form controls
		const nativeGetByName = docProto.getElementsByName;
		if (nativeGetByName) {
			docProto.getElementsByName = function (name: string) {
				const raw = String(name);
				const obfList = Reflect.apply(nativeGetByName, this, [
					obfuscateId(raw, key),
				]) as NodeListOf<HTMLElement>;
				if (obfList.length > 0) return obfList;
				return Reflect.apply(nativeGetByName, this, [raw]);
			};
		}

		// querySelector / querySelectorAll / getElementsByClassName on
		// Document, Element, DocumentFragment, ShadowRoot
		for (const proto of [docProto, elProto, fragProto, shadowProto]) {
			if (!proto) continue;
			const nativeQS = proto.querySelector;
			const nativeQSAProto = proto.querySelectorAll;
			if (nativeQS && nativeQSAProto) {
				proto.querySelector = function (sel: string) {
					const prep = prepareDynamicSelector(String(sel), key, '');
					if (!prep.filters.length) {
						return Reflect.apply(nativeQS, this, [prep.selector]);
					}
					const all = Reflect.apply(nativeQSAProto, this, [
						prep.selector,
					]) as NodeListOf<Element>;
					for (let i = 0; i < all.length; i++) {
						if (elementPassesFilters(all[i]!, prep.filters)) return all[i]!;
					}
					return null;
				};
				proto.querySelectorAll = function (sel: string) {
					const prep = prepareDynamicSelector(String(sel), key, '');
					if (!prep.filters.length) {
						return Reflect.apply(nativeQSAProto, this, [prep.selector]);
					}
					const all = Reflect.apply(nativeQSAProto, this, [
						prep.selector,
					]) as NodeListOf<Element>;
					const matched: Element[] = new win.Array();
					for (let i = 0; i < all.length; i++) {
						if (elementPassesFilters(all[i]!, prep.filters)) {
							matched.push(all[i]!);
						}
					}
					Reflect.defineProperty(matched, 'item', {
						value: (idx: number) => matched[idx] ?? null,
						configurable: true,
					});
					return matched as unknown as NodeListOf<Element>;
				};
			}
			const nativeByCls = (
				proto as { getElementsByClassName?: (n: string) => HTMLCollection }
			).getElementsByClassName;
			if (nativeByCls) {
				(
					proto as { getElementsByClassName?: (n: string) => HTMLCollection }
				).getElementsByClassName = function (names: string) {
					return Reflect.apply(nativeByCls, this, [
						obfuscateClassList(String(names), key),
					]);
				};
			}
		}

		const nativeMatches = elProto.matches;
		if (nativeMatches) {
			const wrappedMatches = function (this: Element, sel: string): boolean {
				const prep = prepareDynamicSelector(String(sel), key, '');
				if (!Reflect.apply(nativeMatches, this, [prep.selector])) return false;
				return !prep.filters.length || elementPassesFilters(this, prep.filters);
			};
			elProto.matches = wrappedMatches;
			if ('webkitMatchesSelector' in elProto) {
				(elProto as unknown as Record<string, unknown>).webkitMatchesSelector =
					wrappedMatches;
			}
		}

		const nativeClosest = elProto.closest;
		if (nativeClosest) {
			const findClosestDynamic = (
				start: Element | null,
				selector: string,
				filters: ReturnType<typeof prepareDynamicSelector>['filters'],
			): Element | null => {
				let cur = start;
				while (cur) {
					if (
						Reflect.apply(nativeMatches, cur, [selector]) &&
						elementPassesFilters(cur, filters)
					) {
						return cur;
					}
					cur = cur.parentElement;
				}
				return null;
			};
			elProto.closest = function (sel: string) {
				const prep = prepareDynamicSelector(String(sel), key, '');
				if (!prep.filters.length) {
					return Reflect.apply(nativeClosest, this, [
						prep.selector,
					]) as Element | null;
				}
				return findClosestDynamic(this, prep.selector, prep.filters);
			};
		}

		// HTMLCollection.prototype.namedItem & HTMLFormControlsCollection.prototype.namedItem
		for (const colProto of [
			win.HTMLCollection?.prototype,
			win.HTMLFormControlsCollection?.prototype,
		]) {
			if (!colProto?.namedItem) continue;
			const nativeNamed = colProto.namedItem;
			colProto.namedItem = function (name: string) {
				const raw = String(name);
				return (
					Reflect.apply(nativeNamed, this, [obfuscateId(raw, key)]) ??
					Reflect.apply(nativeNamed, this, [raw])
				);
			};
		}

		// Custom element tag randomization (yt-icon, ytd-*, ad-slot, etc.)
		const ceProto = win.CustomElementRegistry?.prototype as
			(CustomElementRegistry & Record<string, unknown>) | undefined;
		if (ceProto) {
			const origDefine = ceProto.define as Function | undefined;
			if (typeof origDefine === 'function') {
				const wrappedCbs = new WeakSet<Function>();
				ceProto.define = function (...args: unknown[]) {
					if (args.length > 0 && typeof args[0] === 'string') {
						args[0] = obfuscateTagName(args[0], key);
						const ctor = args[1] as
							| (Function & {
									observedAttributes?: unknown;
									prototype?: { attributeChangedCallback?: unknown };
							  })
							| undefined;
						if (ctor && typeof ctor === 'function') {
							const proto = ctor.prototype;
							const cb = proto?.attributeChangedCallback;
							if (typeof cb === 'function' && !wrappedCbs.has(cb)) {
								const wrapped = function (
									this: Element,
									name: string,
									oldVal: string | null,
									newVal: string | null,
									...rest: unknown[]
								) {
									const rawName = deobfuscateAttrName(String(name), key);
									const lower = rawName.toLowerCase();
									const decOld =
										oldVal !== null
											? decodeAttrValue(this, lower, oldVal)
											: null;
									const decNew =
										newVal !== null
											? decodeAttrValue(this, lower, newVal)
											: null;
									return Reflect.apply(cb, this, [
										rawName,
										decOld,
										decNew,
										...rest,
									]);
								};
								wrappedCbs.add(wrapped);
								try {
									proto.attributeChangedCallback = wrapped;
								} catch {
									// non-writable
								}
							}
							let obsDesc: PropertyDescriptor | undefined;
							let swappedObs = false;
							try {
								const obs = ctor.observedAttributes;
								if (Array.isArray(obs) && obs.length > 0) {
									const expanded: string[] = [];
									for (let i = 0; i < obs.length; i++) {
										const a = String(obs[i]);
										expanded.push(a);
										const lower = a.toLowerCase();
										if (isDataAttr(lower) && !isInternalAttr(lower)) {
											const mapped = obfuscateAttrName(lower, key, '');
											if (mapped !== a) expanded.push(mapped);
										}
									}
									if (expanded.length !== obs.length) {
										obsDesc = Reflect.getOwnPropertyDescriptor(
											ctor,
											'observedAttributes',
										);
										if (!obsDesc || obsDesc.configurable) {
											Reflect.defineProperty(ctor, 'observedAttributes', {
												configurable: true,
												enumerable: obsDesc?.enumerable ?? false,
												get: () => expanded,
											});
											swappedObs = true;
										}
									}
								}
							} catch {
								// ignore
							}
							try {
								return Reflect.apply(origDefine, this, args);
							} finally {
								if (swappedObs) {
									try {
										if (obsDesc) {
											Reflect.defineProperty(
												ctor,
												'observedAttributes',
												obsDesc,
											);
										} else {
											Reflect.deleteProperty(ctor, 'observedAttributes');
										}
									} catch {
										// ignore
									}
								}
							}
						}
						return Reflect.apply(origDefine, this, args);
					}
					return Reflect.apply(origDefine, this, args);
				};
			}
			for (const m of ['get', 'whenDefined'] as const) {
				const orig = ceProto[m] as Function | undefined;
				if (typeof orig !== 'function') continue;
				ceProto[m] = function (...args: unknown[]) {
					if (args.length > 0 && typeof args[0] === 'string') {
						args[0] = obfuscateTagName(args[0], key);
						return Reflect.apply(orig, this, args);
					}
					return Reflect.apply(orig, this, args);
				};
			}
			const origGetName = ceProto.getName as Function | undefined;
			if (typeof origGetName === 'function') {
				ceProto.getName = function (...args: unknown[]) {
					const res = Reflect.apply(origGetName, this, args);
					return typeof res === 'string' ? deobfuscateTagName(res, key) : res;
				};
			}
		}

		const rewriteCreateOpts = (opts: unknown): unknown => {
			if (
				opts &&
				typeof opts === 'object' &&
				typeof (opts as { is?: unknown }).is === 'string'
			) {
				const rawIs = (opts as { is: string }).is;
				const obfIs = obfuscateTagName(rawIs, key);
				if (obfIs !== rawIs) return { ...opts, is: obfIs };
			}
			return opts;
		};

		const nativeCreateEl = docProto.createElement;
		if (typeof nativeCreateEl === 'function') {
			docProto.createElement = function (
				tagName: string,
				options?: ElementCreationOptions,
			) {
				const raw = String(tagName);
				const obf = obfuscateTagName(raw, key);
				const nextOpts =
					options !== undefined ? rewriteCreateOpts(options) : undefined;
				return nextOpts !== undefined
					? Reflect.apply(nativeCreateEl, this, [obf, nextOpts])
					: Reflect.apply(nativeCreateEl, this, [obf]);
			};
		}
		const nativeCreateElNS = docProto.createElementNS;
		if (typeof nativeCreateElNS === 'function') {
			docProto.createElementNS = function (
				ns: string | null,
				qname: string,
				options?: ElementCreationOptions,
			) {
				const raw = String(qname);
				const obf =
					ns === 'http://www.w3.org/1999/xhtml' || ns === null
						? obfuscateTagName(raw, key)
						: raw;
				const nextOpts =
					options !== undefined ? rewriteCreateOpts(options) : undefined;
				return nextOpts !== undefined
					? Reflect.apply(nativeCreateElNS, this, [ns, obf, nextOpts])
					: Reflect.apply(nativeCreateElNS, this, [ns, obf]);
			};
		}

		for (const proto of [docProto, elProto]) {
			if (typeof proto.getElementsByTagName === 'function') {
				const orig = proto.getElementsByTagName;
				proto.getElementsByTagName = function (tag: string) {
					return Reflect.apply(orig, this, [
						obfuscateTagName(String(tag), key),
					]);
				};
			}
			if (typeof proto.getElementsByTagNameNS === 'function') {
				const orig = proto.getElementsByTagNameNS;
				(proto as unknown as Record<string, unknown>).getElementsByTagNameNS =
					function (ns: string | null, local: string) {
						return Reflect.apply(orig, this, [
							ns,
							obfuscateTagName(String(local), key),
						]);
					};
			}
		}

		for (const prop of ['tagName', 'localName'] as const) {
			const desc = Reflect.getOwnPropertyDescriptor(elProto, prop);
			if (desc?.get) {
				const origGet = desc.get;
				Reflect.defineProperty(elProto, prop, {
					...desc,
					get() {
						const res = Reflect.apply(origGet, this, []);
						return typeof res === 'string' &&
							res.length >= 8 &&
							res.charCodeAt(2) === 45
							? deobfuscateTagName(res, key)
							: res;
					},
				});
			}
		}
		const nnDesc = Reflect.getOwnPropertyDescriptor(nodeProto, 'nodeName');
		if (nnDesc?.get) {
			const origNN = nnDesc.get;
			Reflect.defineProperty(nodeProto, 'nodeName', {
				...nnDesc,
				get() {
					const res = Reflect.apply(origNN, this, []);
					return typeof res === 'string' &&
						res.length >= 8 &&
						res.charCodeAt(2) === 45
						? deobfuscateTagName(res, key)
						: res;
				},
			});
		}

		for (const prop of ['innerHTML', 'outerHTML'] as const) {
			const desc = Reflect.getOwnPropertyDescriptor(elProto, prop);
			if (desc?.get) {
				const origGet = desc.get;
				Reflect.defineProperty(elProto, prop, {
					...desc,
					get() {
						const res = Reflect.apply(origGet, this, []);
						return typeof res === 'string'
							? deobfuscateHTMLTags(res, key)
							: res;
					},
				});
			}
		}
		// MutationObserver: attributeFilter + MutationRecord attributeName/oldValue
		const moProto = win.MutationObserver?.prototype;
		if (moProto?.observe) {
			const nativeObserve = moProto.observe;
			moProto.observe = function (
				target: Node,
				options?: MutationObserverInit,
			) {
				if (
					options?.attributeFilter &&
					Array.isArray(options.attributeFilter)
				) {
					const expanded: string[] = [];
					for (let i = 0; i < options.attributeFilter.length; i++) {
						const raw = String(options.attributeFilter[i]);
						expanded.push(raw);
						if (
							raw.length >= 5 &&
							(raw.charCodeAt(0) | 32) === 100 &&
							raw.charCodeAt(4) === 45
						) {
							const lower = raw.toLowerCase();
							if (isDataAttr(lower) && !isInternalAttr(lower)) {
								const mapped = obfuscateAttrName(lower, key, '');
								if (mapped !== raw) expanded.push(mapped);
							}
						}
					}
					return Reflect.apply(nativeObserve, this, [
						target,
						{ ...options, attributeFilter: expanded },
					]);
				}
				return Reflect.apply(nativeObserve, this, [target, options]);
			};
		}
		const mrProto = win.MutationRecord?.prototype;
		if (mrProto) {
			const attrNameDesc = Reflect.getOwnPropertyDescriptor(
				mrProto,
				'attributeName',
			);
			const origAttrNameGet = attrNameDesc?.get;
			if (attrNameDesc && origAttrNameGet) {
				Reflect.defineProperty(mrProto, 'attributeName', {
					...attrNameDesc,
					get() {
						const raw = Reflect.apply(origAttrNameGet, this, []);
						return typeof raw === 'string'
							? deobfuscateAttrName(raw, key)
							: raw;
					},
				});
			}
			const oldValDesc = Reflect.getOwnPropertyDescriptor(mrProto, 'oldValue');
			if (oldValDesc?.get) {
				const origOldValGet = oldValDesc.get;
				Reflect.defineProperty(mrProto, 'oldValue', {
					...oldValDesc,
					get() {
						const raw = Reflect.apply(origOldValGet, this, []);
						if (typeof raw !== 'string') return raw;
						const rec = this as MutationRecord;
						if (rec.type === 'attributes' && rec.target?.nodeType === 1) {
							const rawName = origAttrNameGet
								? Reflect.apply(origAttrNameGet, this, [])
								: rec.attributeName;
							if (typeof rawName === 'string') {
								const decoded = deobfuscateAttrName(rawName, key).toLowerCase();
								return decodeAttrValue(rec.target as Element, decoded, raw);
							}
						}
						return raw;
					},
				});
			}
		}
	}

	state.hydrateInitial = () => {
		if (!state.signal.aborted) hydrateSubtree(doc, true);
	};

	if (host.onFrameInit) {
		try {
			host.onFrameInit(win, {
				url: state.virtualUrl.href,
				isTop: win === state.topWin,
				frame: state.frame,
			});
		} catch (err) {
			host.onError?.({
				url: state.virtualUrl.href,
				stage: 'mount',
				error: err,
			});
		}
	}

	return {
		writeInitial: state.writeInitial,
		hydrateInitial: state.hydrateInitial,
	};
}
