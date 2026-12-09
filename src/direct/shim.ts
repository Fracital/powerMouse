// Ultra-lightweight No-SW runtime shim installed directly into a same-origin
// iframe's Window by DirectLoader. Zero Service Worker, zero 466 KB inject
// bundle evaluation: shares the host's transport, response/JS cache,
// in-memory cookie jar, and compiled core.wasm directly across realms.

import {
	deobfuscateAttrName,
	deobfuscateClassList,
	deobfuscateId,
	obfuscateAttrName,
	obfuscateClassList,
	obfuscateId,
	obfuscateSelector,
	obfuscateToken,
} from '../domObfuscate';
import {
	createDirectAccess,
	createVirtualLocation,
	type DirectLocation,
} from './access';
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
	rewriteHtmlFragment: (html: string, baseUrl: string) => string;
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

const textDecoder = new TextDecoder();
const STATE_KEY = Symbol.for('__d_st');

// Neutral placeholder attributes emitted by rewriteHtmlSync/rewriteHtmlFragment
// for un-inlined external resources so the browser never bypasses the transport.
export const ATTR_SCRIPT_SRC = 'data-d-s';
export const ATTR_IMG_SRC = 'data-d-i';
export const ATTR_MEDIA_SRC = 'data-d-v';
export const ATTR_LINK_HREF = 'data-d-l';
export const ATTR_FRAME_SRC = 'data-d-f';
export const ATTR_FRAME_SRCDOC = 'data-d-sd';
export const ATTR_SCRIPT_MODULE = 'data-d-m';
export const ATTR_RAW_NAME = 'data-d-rn';

const INTERNAL_ATTRS = new Set([
	ATTR_SCRIPT_SRC,
	ATTR_IMG_SRC,
	ATTR_MEDIA_SRC,
	ATTR_LINK_HREF,
	ATTR_FRAME_SRC,
	ATTR_FRAME_SRCDOC,
	ATTR_SCRIPT_MODULE,
	ATTR_RAW_NAME,
]);

const HYDRATE_SELECTOR =
	`script[${ATTR_SCRIPT_SRC}],img[${ATTR_IMG_SRC}],video[${ATTR_MEDIA_SRC}],` +
	`audio[${ATTR_MEDIA_SRC}],source[${ATTR_MEDIA_SRC}],link[${ATTR_LINK_HREF}],iframe`;

export function isSafeFramePayload(val: string): boolean {
	return val.length > 128 || val.includes(';') || val.includes('{');
}

export function shortSafeFrameToken(raw: string, key: string): string {
	let h = 2166136261;
	for (let i = 0; i < raw.length; i++) {
		h ^= raw.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return obfuscateId(`sf_${(h >>> 0).toString(36)}`, key);
}

function headersFromInit(
	init: HeadersInit | undefined,
	WinHeaders: typeof Headers,
): Record<string, string> {
	const out: Record<string, string> = {};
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
		for (const k of Object.keys(init)) {
			out[k] = (init as Record<string, string>)[k]!;
		}
	}
	return out;
}

function isExternalUrl(raw: string): boolean {
	if (!raw) return false;
	const trimmed = raw.trim();
	if (
		trimmed.startsWith('blob:') ||
		trimmed.startsWith('data:') ||
		trimmed.startsWith('about:') ||
		trimmed.startsWith('javascript:') ||
		trimmed.startsWith('#')
	) {
		return false;
	}
	return true;
}

function camelToDataAttr(prop: string): string {
	return `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
}

function dataAttrToCamel(attr: string): string {
	return attr
		.slice(5)
		.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

/**
 * Splits a `document.write()` chunk into a complete, rewritable prefix and any
 * incomplete trailing `<script`, `<style`, or open `<tag` fragment to buffer
 * until the next `write()` or `close()`.
 */
function splitIncompleteWrite(buf: string): [ready: string, hold: string] {
	const lower = buf.toLowerCase();
	const lastScriptOpen = lower.lastIndexOf('<script');
	if (lastScriptOpen >= 0 && lower.indexOf('</script>', lastScriptOpen) < 0) {
		return [buf.slice(0, lastScriptOpen), buf.slice(lastScriptOpen)];
	}
	const lastStyleOpen = lower.lastIndexOf('<style');
	if (lastStyleOpen >= 0 && lower.indexOf('</style>', lastStyleOpen) < 0) {
		return [buf.slice(0, lastStyleOpen), buf.slice(lastStyleOpen)];
	}
	const lastLt = buf.lastIndexOf('<');
	if (lastLt >= 0 && buf.indexOf('>', lastLt) < 0) {
		return [buf.slice(0, lastLt), buf.slice(lastLt)];
	}
	return [buf, ''];
}

interface MutableWinState {
	virtualUrl: URL;
	topWin: Window;
	frame: DirectFrameHandle;
	signal: AbortSignal;
	referrer: string;
	writeBuf: string;
	scriptQueue: Promise<void>;
	attachClick: () => void;
	writeInitial: (html: string) => void;
	hydrateInitial: () => void;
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
		// Re-bind mutable per-navigation state (supports frame.navigate(),
		// installBlankChild -> iframe.src/srcdoc, and doc.open() cleanly).
		existing.virtualUrl = virtualUrl;
		existing.topWin = topWin;
		existing.frame = frame;
		existing.signal = signal;
		existing.referrer = referrer;
		existing.writeBuf = '';
		existing.scriptQueue = Promise.resolve();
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

	const doc = win.document;
	const rawEval = win.eval;
	const elProto = win.Element.prototype;
	const docProto = win.Document.prototype;
	const nativeSetAttr = elProto.setAttribute;
	const nativeGetAttr = elProto.getAttribute;
	const nativeHasAttr = elProto.hasAttribute;
	const nativeRemoveAttr = elProto.removeAttribute;
	const nativeGetAttrNames = elProto.getAttributeNames;
	const nativeAppendChild = win.Node.prototype.appendChild;
	const nativeInsertBefore = win.Node.prototype.insertBefore;
	const nativeReplaceChild = win.Node.prototype.replaceChild;
	const nativeQSA = elProto.querySelectorAll;
	const nativeDocQSA = docProto.querySelectorAll;
	const nativeWrite = docProto.write;
	const nativeWriteln = docProto.writeln;
	const nativeOpen = docProto.open;
	const nativeClose = docProto.close;
	const key = host.obfuscateKey;

	const state: MutableWinState = {
		virtualUrl,
		topWin,
		frame,
		signal,
		referrer,
		writeBuf: '',
		scriptQueue: Promise.resolve(),
		attachClick: () => {},
		writeInitial: (html: string) => {
			Reflect.apply(nativeWrite, doc, [html]);
		},
		hydrateInitial: () => {},
	};
	win[STATE_KEY] = state;

	// Register this window's virtual origin for cross-frame MessageEvent.origin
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

	// --- SafeFrame window.name deobfuscation (Chrome + Firefox Window.prototype) ---
	const frameElSelf = win.frameElement as HTMLIFrameElement | null;
	if (frameElSelf) {
		const winNameDesc =
			Reflect.getOwnPropertyDescriptor(win, 'name') ??
			(win.Window?.prototype
				? Reflect.getOwnPropertyDescriptor(win.Window.prototype, 'name')
				: undefined);
		if (winNameDesc?.configurable !== false) {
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
			return import(/* @vite-ignore */ blobUrl);
		},
		apiName: host.apiName,
		windowLocations: host.windowLocations,
	};

	const vLoc = createVirtualLocation(accessCtx);
	host.windowLocations.set(win, vLoc);
	const accessApi = createDirectAccess(accessCtx, vLoc);

	// Expose the lightweight access API on the frame's global (non-enumerable).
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

	// Optional frameBridge for host <-> ad frame messaging.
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

	// --- <a href> click interception (re-attached on doc.open / re-mount) ---
	const onClick = (ev: Event) => {
		if (ev.defaultPrevented) return;
		let cur = ev.target as Element | null;
		while (cur && cur.tagName !== 'A') cur = cur.parentElement;
		if (!cur) return;
		const rawHref = Reflect.apply(nativeGetAttr, cur, ['href']) as
			string | null;
		if (!rawHref || !isExternalUrl(rawHref)) return;
		const resolved = resolveUrl(rawHref);
		const target = (
			(Reflect.apply(nativeGetAttr, cur, ['target']) as string | null) || ''
		).toLowerCase();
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
	state.attachClick = () => {
		doc.removeEventListener('click', onClick, false);
		doc.addEventListener('click', onClick, false);
	};
	state.attachClick();

	// --- Virtual document metadata & in-memory cookies ---
	const defineDocGetter = (
		prop: string,
		get: () => string,
		set?: (v: string) => void,
	) => {
		try {
			Reflect.defineProperty(doc, prop, {
				configurable: true,
				enumerable: true,
				get,
				...(set ? { set } : {}),
			});
		} catch {
			// non-configurable in some engines
		}
	};

	defineDocGetter('URL', () => state.virtualUrl.href);
	defineDocGetter('documentURI', () => state.virtualUrl.href);
	defineDocGetter(
		'domain',
		() => state.virtualUrl.hostname,
		() => {
			// no-op virtual domain relaxation
		},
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
		// ignore if non-configurable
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

	// --- fetch() over transport (cross-realm safe, zero-copy Response) ---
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
		const respHeaders = new win.Headers(res.headers);
		const bodyVal =
			res.status === 204 || res.status === 304 || res.status === 205
				? null
				: (res.bytes as BodyInit);
		return new win.Response(bodyVal, {
			status: res.status || 200,
			statusText: res.statusText || 'OK',
			headers: respHeaders,
		});
	}) as typeof fetch;

	// --- navigator.sendBeacon() over transport ---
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

	// --- XMLHttpRequest over transport (supports responseXML for IMA VAST/VMAP) ---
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
		private reqHeaders: Record<string, string> = {};
		private respHeaders: Record<string, string> = {};
		private aborted = false;
		private timer: ReturnType<typeof setTimeout> | null = null;

		open(method: string, url: string | URL): void {
			this.method = method.toUpperCase();
			this.reqUrl = resolveUrl(String(url));
			this.reqHeaders = {};
			this.aborted = false;
			this.responseXML = null;
			this.setState(1);
		}

		setRequestHeader(name: string, value: string): void {
			this.reqHeaders[name] = value;
		}

		getResponseHeader(name: string): string | null {
			return this.respHeaders[name.toLowerCase()] ?? null;
		}

		getAllResponseHeaders(): string {
			let out = '';
			for (const k of Object.keys(this.respHeaders)) {
				out += `${k}: ${this.respHeaders[k]}\r\n`;
			}
			return out;
		}

		overrideMimeType(): void {
			// no-op
		}

		abort(): void {
			this.clearTimer();
			this.aborted = true;
			this.readyState = 0;
			this.fire('abort');
			this.fire('loadend');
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
				? (body as Document).documentElement.outerHTML
				: ((body as BodyInit | null | undefined) ?? null);

			this.fire('loadstart');
			if (this.timeout > 0) {
				this.timer = setTimeout(() => {
					if (this.aborted || this.readyState === 4) return;
					this.aborted = true;
					this.status = 0;
					this.setState(4);
					this.fire('timeout');
					this.fire('loadend');
				}, this.timeout);
			}

			void host
				.fetchRaw(this.reqUrl, {
					method: this.method,
					headers: this.reqHeaders,
					body: payload,
					referrer: state.virtualUrl.href,
					origin: state.virtualUrl.origin,
					signal: state.signal,
				})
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

	// --- Dynamic <script>, <img>, <video>/<audio>/<source>, <link>, <iframe> ---
	const pendingScriptSrc = new WeakMap<HTMLScriptElement, string>();
	const pendingLinkHref = new WeakMap<HTMLLinkElement, string>();
	const pendingFrameSrc = new WeakMap<HTMLIFrameElement, string>();
	const pendingFrameSrcdoc = new WeakMap<HTMLIFrameElement, string>();
	const mountedFrameSrc = new WeakMap<HTMLIFrameElement, string>();
	const mountedSrcdoc = new WeakMap<HTMLIFrameElement, string>();
	const mountedBlank = new WeakSet<HTMLIFrameElement>();
	const startedScripts = new WeakSet<HTMLScriptElement>();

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
					Reflect.apply(scriptSrcDesc.get!, this, [])
				);
			},
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) {
					pendingScriptSrc.set(this as HTMLScriptElement, resolveUrl(raw));
				} else {
					Reflect.apply(scriptSrcDesc.set!, this, [v]);
				}
			},
		});
	}

	// Dynamic inline script text rewriting (`script.text = ...`)
	const scriptTextDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLScriptElement.prototype,
		'text',
	);
	if (scriptTextDesc?.get && scriptTextDesc.set) {
		Reflect.defineProperty(win.HTMLScriptElement.prototype, 'text', {
			...scriptTextDesc,
			set(v: string) {
				const raw = String(v ?? '');
				const isMod = (this as HTMLScriptElement).type === 'module';
				Reflect.apply(scriptTextDesc.set!, this, [
					raw.trim()
						? host.rewriteScript(raw, state.virtualUrl.href, isMod)
						: raw,
				]);
			},
		});
	}

	// Dynamic `textContent` rewriting on `<script>` and `<style>` elements
	const textContentDesc = Reflect.getOwnPropertyDescriptor(
		win.Node.prototype,
		'textContent',
	);
	if (textContentDesc?.set) {
		const nativeTextSet = textContentDesc.set;
		Reflect.defineProperty(win.Node.prototype, 'textContent', {
			...textContentDesc,
			set(v: string | null) {
				if (v !== null && (this as Node).nodeType === 1) {
					const tag = (this as Element).tagName;
					if (tag === 'SCRIPT') {
						const raw = String(v);
						const isMod = (this as HTMLScriptElement).type === 'module';
						Reflect.apply(nativeTextSet, this, [
							raw.trim()
								? host.rewriteScript(raw, state.virtualUrl.href, isMod)
								: raw,
						]);
						return;
					}
					if (tag === 'STYLE') {
						Reflect.apply(nativeTextSet, this, [
							host.rewriteCss(String(v), state.virtualUrl.href),
						]);
						return;
					}
				}
				Reflect.apply(nativeTextSet, this, [v]);
			},
		});
	}

	const imgSrcDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLImageElement.prototype,
		'src',
	);
	const loadDirectImg = (
		img: HTMLImageElement,
		rawUrl: string,
		preResolved = false,
	) => {
		if (state.signal.aborted) return;
		const resolved = preResolved ? rawUrl : resolveUrl(rawUrl);
		void host
			.fetchBlobUrl(resolved, state.signal)
			.then((blobUrl) => {
				if (state.signal.aborted) return;
				if (imgSrcDesc?.set) Reflect.apply(imgSrcDesc.set, img, [blobUrl]);
			})
			.catch(() => {
				if (!state.signal.aborted) img.dispatchEvent(new win.Event('error'));
			});
	};
	if (imgSrcDesc?.get && imgSrcDesc.set) {
		Reflect.defineProperty(win.HTMLImageElement.prototype, 'src', {
			...imgSrcDesc,
			set(v: string) {
				const raw = String(v);
				if (isExternalUrl(raw)) loadDirectImg(this as HTMLImageElement, raw);
				else Reflect.apply(imgSrcDesc.set!, this, [v]);
			},
		});
	}

	// Media elements (<video>, <audio>, <source>) for IMA video creatives
	const mediaSrcSetters = new Map<string, (this: Element, v: string) => void>();
	for (const [tag, ctor] of [
		['VIDEO', win.HTMLMediaElement],
		['AUDIO', win.HTMLMediaElement],
		['SOURCE', win.HTMLSourceElement],
	] as const) {
		if (!ctor?.prototype) continue;
		const desc = Reflect.getOwnPropertyDescriptor(ctor.prototype, 'src');
		if (desc?.set && !mediaSrcSetters.has(tag)) {
			const nativeSetter = desc.set;
			mediaSrcSetters.set(tag, nativeSetter);
			if (tag !== 'AUDIO') {
				Reflect.defineProperty(ctor.prototype, 'src', {
					...desc,
					set(v: string) {
						const raw = String(v);
						if (isExternalUrl(raw)) {
							loadDirectMedia(this as Element, raw, false);
						} else {
							Reflect.apply(nativeSetter, this, [v]);
						}
					},
				});
			}
		}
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
				if (isExternalUrl(raw)) {
					pendingLinkHref.set(this as HTMLLinkElement, resolveUrl(raw));
				} else {
					Reflect.apply(linkHrefDesc.set!, this, [v]);
				}
			},
		});
	}

	const mountJsIframeSrc = (iframeEl: HTMLIFrameElement, jsUrl: string) => {
		const expr = jsUrl.slice('javascript:'.length).trim();
		if (!expr) return;
		try {
			const result = Reflect.apply(rawEval, win, [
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
			}
		} catch (err) {
			host.onError?.({
				url: state.virtualUrl.href,
				stage: 'script',
				error: err,
			});
		}
	};

	const iframeSrcDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLIFrameElement.prototype,
		'src',
	);
	if (iframeSrcDesc?.get && iframeSrcDesc.set) {
		Reflect.defineProperty(win.HTMLIFrameElement.prototype, 'src', {
			...iframeSrcDesc,
			get() {
				return (
					pendingFrameSrc.get(this as HTMLIFrameElement) ??
					Reflect.apply(iframeSrcDesc.get!, this, [])
				);
			},
			set(v: string) {
				const raw = String(v);
				const el = this as HTMLIFrameElement;
				if (raw.trim().toLowerCase().startsWith('javascript:')) {
					pendingFrameSrc.set(el, raw);
					if (el.isConnected) mountJsIframeSrc(el, raw.trim());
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
				} else {
					pendingFrameSrc.delete(el);
					Reflect.apply(iframeSrcDesc.set!, el, [v]);
				}
			},
		});
	}

	// --- HTMLIFrameElement.prototype.srcdoc interception ---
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

	// --- HTMLIFrameElement.prototype.name SafeFrame-safe handling ---
	const iframeNameDesc = Reflect.getOwnPropertyDescriptor(
		win.HTMLIFrameElement.prototype,
		'name',
	);
	if (iframeNameDesc?.get && iframeNameDesc.set) {
		Reflect.defineProperty(win.HTMLIFrameElement.prototype, 'name', {
			...iframeNameDesc,
			get() {
				const el = this as HTMLIFrameElement;
				const stored = host.rawIframeNames.get(el);
				if (stored !== undefined) return stored;
				const raw = String(Reflect.apply(iframeNameDesc.get!, el, []));
				return key && raw ? deobfuscateId(raw, key) : raw;
			},
			set(v: string) {
				const el = this as HTMLIFrameElement;
				const str = String(v ?? '');
				host.rawIframeNames.set(el, str);
				Reflect.apply(iframeNameDesc.set!, el, [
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
	) => {
		if (state.signal.aborted || startedScripts.has(scriptEl)) return;
		startedScripts.add(scriptEl);
		pendingScriptSrc.set(scriptEl, resolved);
		const isAsync =
			scriptEl.async &&
			!Reflect.apply(nativeHasAttr, scriptEl, [ATTR_SCRIPT_SRC]);

		if (isModule) {
			const blobPromise = host.fetchScriptBlobUrl(resolved, true, state.signal);
			void blobPromise
				.then((blobUrl) => {
					if (state.signal.aborted) return;
					if (scriptSrcDesc?.set)
						Reflect.apply(scriptSrcDesc.set, scriptEl, [blobUrl]);
				})
				.catch(() => {
					if (!state.signal.aborted)
						scriptEl.dispatchEvent(new win.Event('error'));
				});
			return;
		}

		// Start fetch+rewrite immediately (concurrently across workers)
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
			state.scriptQueue = state.scriptQueue.then(execute, execute);
		}
	};

	const loadDirectStylesheet = (linkEl: HTMLLinkElement, resolved: string) => {
		if (state.signal.aborted) return;
		void host
			.fetchStylesheet(resolved, state.signal)
			.then((css) => {
				if (state.signal.aborted) return;
				const style = doc.createElement('style');
				style.textContent = css;
				Reflect.apply(nativeAppendChild, doc.head || doc.documentElement, [
					style,
				]);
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
				if (placeholder)
					Reflect.apply(nativeRemoveAttr, scriptEl, [ATTR_SCRIPT_SRC]);
				Reflect.apply(nativeRemoveAttr, scriptEl, ['src']);
				runExternalScript(scriptEl, resolved, Boolean(isModule));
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
		} else if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') {
			const placeholder = Reflect.apply(nativeGetAttr, el, [ATTR_MEDIA_SRC]) as
				string | null;
			if (placeholder) {
				Reflect.apply(nativeRemoveAttr, el, [ATTR_MEDIA_SRC]);
				loadDirectMedia(el, placeholder, true);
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
			const rel = (
				(Reflect.apply(nativeGetAttr, linkEl, ['rel']) as string | null) || ''
			).toLowerCase();
			const href =
				pendingLinkHref.get(linkEl) ||
				(Reflect.apply(nativeGetAttr, linkEl, ['href']) as string | null);
			if (rel === 'stylesheet' && href && isExternalUrl(href)) {
				const resolved = resolveUrl(href);
				pendingLinkHref.delete(linkEl);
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
			if (src && src.trim().toLowerCase().startsWith('javascript:')) {
				if (mountedFrameSrc.get(iframeEl) !== src) {
					mountedFrameSrc.set(iframeEl, src);
					mountJsIframeSrc(iframeEl, src.trim());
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
			} else if (!mountedBlank.has(iframeEl)) {
				mountedBlank.add(iframeEl);
				host.installBlankChild(
					iframeEl,
					state.virtualUrl,
					state.topWin,
					state.frame,
					state.signal,
				);
			}
		}
	};

	const hydrateSubtree = (
		root: Element | Document,
		executeScripts: boolean,
	) => {
		if (root.nodeType === 1) {
			const el = root as Element;
			if (!el.isConnected) return;
			hydrateElement(el, executeScripts);
			// Leaf-node fast path: skip QSA on elements with no element children.
			if (!el.firstElementChild) return;
		}
		const nodes = Reflect.apply(
			root.nodeType === 9 ? nativeDocQSA : nativeQSA,
			root,
			[HYDRATE_SELECTOR],
		) as NodeListOf<Element>;
		for (let i = 0; i < nodes.length; i++) {
			hydrateElement(nodes[i]!, executeScripts);
		}
	};

	const handleInsertedNode = (node: Node) => {
		if (node.nodeType === 1) {
			hydrateSubtree(node as Element, true);
		} else if (node.nodeType === 11) {
			const kids = (node as DocumentFragment).children;
			for (let i = 0; i < kids.length; i++) hydrateSubtree(kids[i]!, true);
		}
	};

	// --- Node & Element DOM insertion hooks ---
	win.Node.prototype.appendChild = function <T extends Node>(child: T): T {
		const res = Reflect.apply(nativeAppendChild, this, [child]) as T;
		handleInsertedNode(child);
		return res;
	};

	win.Node.prototype.insertBefore = function <T extends Node>(
		child: T,
		ref: Node | null,
	): T {
		const res = Reflect.apply(nativeInsertBefore, this, [child, ref]) as T;
		handleInsertedNode(child);
		return res;
	};

	win.Node.prototype.replaceChild = function <T extends Node>(
		node: Node,
		child: T,
	): T {
		const res = Reflect.apply(nativeReplaceChild, this, [node, child]) as T;
		handleInsertedNode(node);
		return res;
	};

	for (const methodName of [
		'append',
		'prepend',
		'after',
		'before',
		'replaceWith',
	] as const) {
		const nativeMethod = elProto[methodName] as
			((...nodes: (Node | string)[]) => void) | undefined;
		if (!nativeMethod) continue;
		(elProto as unknown as Record<string, unknown>)[methodName] = function (
			...nodes: (Node | string)[]
		) {
			Reflect.apply(nativeMethod, this, nodes);
			for (let i = 0; i < nodes.length; i++) {
				const n = nodes[i];
				if (n && typeof n !== 'string') handleInsertedNode(n);
			}
		};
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
			if (res) handleInsertedNode(res);
			return res;
		};
	}

	// --- document.open / write / writeln / close (split-chunk safe) ---
	const flushWrite = (targetDoc: Document, html: string, ln: boolean) => {
		if (!html) return;
		const rewritten = host.rewriteHtmlFragment(html, state.virtualUrl.href);
		Reflect.apply(ln ? nativeWriteln : nativeWrite, targetDoc, [rewritten]);
		if (rewritten.includes('data-d-') || /<iframe\b/i.test(rewritten)) {
			hydrateSubtree(targetDoc, true);
		}
	};

	docProto.open = function (this: Document, ...args: unknown[]) {
		state.writeBuf = '';
		const res = Reflect.apply(nativeOpen, this, args);
		state.attachClick();
		return res;
	} as typeof document.open;

	docProto.write = function (...args: string[]) {
		const combined = state.writeBuf + args.join('');
		const [ready, hold] = splitIncompleteWrite(combined);
		state.writeBuf = hold;
		if (ready) flushWrite(this as Document, ready, false);
	};

	docProto.writeln = function (...args: string[]) {
		const combined = state.writeBuf + args.join('') + '\n';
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

	// --- innerHTML / outerHTML / insertAdjacentHTML (HTML-spec: no script exec) ---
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
						host.rewriteCss(raw, state.virtualUrl.href),
					]);
					return;
				}
				if (tag === 'SCRIPT') {
					Reflect.apply(nativeInnerSet, this, [
						host.rewriteScript(
							raw,
							state.virtualUrl.href,
							(this as HTMLScriptElement).type === 'module',
						),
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

	// --- Element.prototype.setAttribute / getAttribute (ALWAYS active) ---
	elProto.setAttribute = function (name: string, value: string) {
		const lower = String(name).toLowerCase();
		const valStr = String(value);
		const tag = this.tagName;
		if (lower === 'src') {
			if (tag === 'IMG' && isExternalUrl(valStr)) {
				loadDirectImg(this as HTMLImageElement, valStr);
				return;
			}
			if (
				(tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') &&
				isExternalUrl(valStr)
			) {
				loadDirectMedia(this, valStr);
				return;
			}
			if (tag === 'SCRIPT' && isExternalUrl(valStr)) {
				pendingScriptSrc.set(this as HTMLScriptElement, resolveUrl(valStr));
				return;
			}
			if (tag === 'IFRAME') {
				const el = this as HTMLIFrameElement;
				if (valStr.trim().toLowerCase().startsWith('javascript:')) {
					pendingFrameSrc.set(el, valStr);
					if (el.isConnected) mountJsIframeSrc(el, valStr.trim());
					return;
				}
				if (isExternalUrl(valStr)) {
					const resolved = resolveUrl(valStr);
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
					return;
				}
			}
		} else if (lower === 'href' && tag === 'LINK' && isExternalUrl(valStr)) {
			pendingLinkHref.set(this as HTMLLinkElement, resolveUrl(valStr));
			return;
		} else if (lower === 'srcdoc' && tag === 'IFRAME') {
			const el = this as HTMLIFrameElement;
			pendingFrameSrcdoc.set(el, valStr);
			if (el.isConnected) {
				mountedSrcdoc.set(el, valStr);
				void host.mountSrcdocChild(
					el,
					valStr,
					state.virtualUrl,
					state.topWin,
					state.frame,
					state.signal,
				);
			}
			return;
		}
		if (lower === 'name' && tag === 'IFRAME') {
			host.rawIframeNames.set(this as HTMLIFrameElement, valStr);
			if (key) {
				const encoded = isSafeFramePayload(valStr)
					? shortSafeFrameToken(valStr, key)
					: obfuscateId(valStr, key);
				return Reflect.apply(nativeSetAttr, this, [name, encoded]);
			}
			return Reflect.apply(nativeSetAttr, this, [name, valStr]);
		}
		if (key) {
			if (lower === 'id' || lower === 'name') {
				return Reflect.apply(nativeSetAttr, this, [
					name,
					obfuscateId(valStr, key),
				]);
			}
			if (lower === 'class') {
				return Reflect.apply(nativeSetAttr, this, [
					name,
					obfuscateClassList(valStr, key),
				]);
			}
			if (
				lower.charCodeAt(0) === 100 &&
				lower.startsWith('data-') &&
				!INTERNAL_ATTRS.has(lower)
			) {
				return Reflect.apply(nativeSetAttr, this, [
					obfuscateAttrName(lower, key, ''),
					valStr,
				]);
			}
		}
		return Reflect.apply(nativeSetAttr, this, [name, valStr]);
	};

	elProto.getAttribute = function (name: string) {
		const lower = String(name).toLowerCase();
		const tag = this.tagName;
		if (lower === 'src') {
			if (tag === 'SCRIPT') {
				const p = pendingScriptSrc.get(this as HTMLScriptElement);
				if (p !== undefined) return p;
			} else if (tag === 'IFRAME') {
				const p = pendingFrameSrc.get(this as HTMLIFrameElement);
				if (p !== undefined) return p;
			}
		} else if (lower === 'href' && tag === 'LINK') {
			const p = pendingLinkHref.get(this as HTMLLinkElement);
			if (p !== undefined) return p;
		} else if (lower === 'srcdoc' && tag === 'IFRAME') {
			const p = pendingFrameSrcdoc.get(this as HTMLIFrameElement);
			if (p !== undefined) return p;
		} else if (lower === 'name' && tag === 'IFRAME') {
			const stored = host.rawIframeNames.get(this as HTMLIFrameElement);
			if (stored !== undefined) return stored;
		}
		if (key) {
			if (
				lower.charCodeAt(0) === 100 &&
				lower.startsWith('data-') &&
				!INTERNAL_ATTRS.has(lower)
			) {
				const obf = Reflect.apply(nativeGetAttr, this, [
					obfuscateAttrName(lower, key, ''),
				]) as string | null;
				if (obf !== null) return obf;
			}
			const raw = Reflect.apply(nativeGetAttr, this, [name]) as string | null;
			if (raw === null) return null;
			if (lower === 'id' || lower === 'name') return deobfuscateId(raw, key);
			if (lower === 'class') return deobfuscateClassList(raw, key);
			return raw;
		}
		return Reflect.apply(nativeGetAttr, this, [name]) as string | null;
	};

	// --- Full DOM obfuscation hooks (when obfuscateKey is active) ---
	if (key) {
		elProto.hasAttribute = function (name: string) {
			const lower = String(name).toLowerCase();
			if (
				lower.charCodeAt(0) === 100 &&
				lower.startsWith('data-') &&
				!INTERNAL_ATTRS.has(lower)
			) {
				if (
					Reflect.apply(nativeHasAttr, this, [
						obfuscateAttrName(lower, key, ''),
					])
				) {
					return true;
				}
			}
			return Reflect.apply(nativeHasAttr, this, [name]) as boolean;
		};

		elProto.removeAttribute = function (name: string) {
			const lower = String(name).toLowerCase();
			if (lower === 'name' && this.tagName === 'IFRAME') {
				host.rawIframeNames.delete(this as HTMLIFrameElement);
			}
			if (
				lower.charCodeAt(0) === 100 &&
				lower.startsWith('data-') &&
				!INTERNAL_ATTRS.has(lower)
			) {
				Reflect.apply(nativeRemoveAttr, this, [
					obfuscateAttrName(lower, key, ''),
				]);
			}
			return Reflect.apply(nativeRemoveAttr, this, [name]);
		};

		elProto.getAttributeNames = function () {
			const names = Reflect.apply(nativeGetAttrNames, this, []) as string[];
			const out: string[] = [];
			for (let i = 0; i < names.length; i++) {
				const n = names[i]!;
				if (INTERNAL_ATTRS.has(n)) continue;
				out.push(deobfuscateAttrName(n, key));
			}
			return out;
		};

		// id & className properties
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

		// classList Proxy
		const classListDesc = Reflect.getOwnPropertyDescriptor(
			elProto,
			'classList',
		);
		if (classListDesc?.get) {
			const nativeClassListGet = classListDesc.get;
			const classListCache = new WeakMap<Element, DOMTokenList>();
			Reflect.defineProperty(elProto, 'classList', {
				...classListDesc,
				get() {
					const el = this as Element;
					const cached = classListCache.get(el);
					if (cached) return cached;
					const native = Reflect.apply(
						nativeClassListGet,
						el,
						[],
					) as DOMTokenList;
					const proxy = new Proxy(native, {
						get(target, prop) {
							if (prop === 'add') {
								return (...tokens: string[]) =>
									target.add(...tokens.map((t) => obfuscateToken(t, key)));
							}
							if (prop === 'remove') {
								return (...tokens: string[]) =>
									target.remove(...tokens.map((t) => obfuscateToken(t, key)));
							}
							if (prop === 'toggle') {
								return (token: string, force?: boolean) =>
									force === undefined
										? target.toggle(obfuscateToken(token, key))
										: target.toggle(obfuscateToken(token, key), force);
							}
							if (prop === 'contains') {
								return (token: string) =>
									target.contains(obfuscateToken(token, key));
							}
							if (prop === 'replace') {
								return (oldTok: string, newTok: string) =>
									target.replace(
										obfuscateToken(oldTok, key),
										obfuscateToken(newTok, key),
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
							if (typeof prop === 'string' && /^\d+$/.test(prop)) {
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
					classListCache.set(el, proxy);
					return proxy;
				},
			});
		}

		// dataset Proxy (HTMLElement + SVGElement)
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
						if (INTERNAL_ATTRS.has(n)) continue;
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

		// Selectors: getElementById, getElementsByClassName, getElementsByName,
		// querySelector, querySelectorAll, matches, closest
		const nativeGetById = docProto.getElementById;
		docProto.getElementById = function (id: string) {
			return (
				Reflect.apply(nativeGetById, this, [obfuscateId(String(id), key)]) ??
				Reflect.apply(nativeGetById, this, [id])
			);
		};

		const nativeGetByName = docProto.getElementsByName;
		if (nativeGetByName) {
			docProto.getElementsByName = function (name: string) {
				return Reflect.apply(nativeGetByName, this, [
					obfuscateId(String(name), key),
				]);
			};
		}

		for (const proto of [docProto, elProto]) {
			const nativeQS = proto.querySelector;
			const nativeQSAProto = proto.querySelectorAll;
			const nativeByCls = proto.getElementsByClassName;
			proto.querySelector = function (sel: string) {
				return Reflect.apply(nativeQS, this, [
					obfuscateSelector(String(sel), key, ''),
				]);
			};
			proto.querySelectorAll = function (sel: string) {
				return Reflect.apply(nativeQSAProto, this, [
					obfuscateSelector(String(sel), key, ''),
				]);
			};
			if (nativeByCls) {
				proto.getElementsByClassName = function (names: string) {
					return Reflect.apply(nativeByCls, this, [
						obfuscateClassList(String(names), key),
					]);
				};
			}
		}

		const nativeMatches = elProto.matches;
		if (nativeMatches) {
			elProto.matches = function (sel: string) {
				return Reflect.apply(nativeMatches, this, [
					obfuscateSelector(String(sel), key, ''),
				]) as boolean;
			};
		}

		const nativeClosest = elProto.closest;
		if (nativeClosest) {
			elProto.closest = function (sel: string) {
				return Reflect.apply(nativeClosest, this, [
					obfuscateSelector(String(sel), key, ''),
				]) as Element | null;
			};
		}
	}

	state.hydrateInitial = () => {
		if (!state.signal.aborted) hydrateSubtree(doc, true);
	};

	// Notify host init hook synchronously before document markup executes.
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
