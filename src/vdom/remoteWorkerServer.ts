import {
	RafLoopDetector,
	ServerWorkerHost,
	type ExecutionMigrationSnapshot,
} from './smartOffload';
import { VdomWorkerRuntime } from './vdomWorker';
import { decodeWireFrame, encodeWireFrame, WIRE_OP } from './WireProtocol';

export { RafLoopDetector, ServerWorkerHost };
export type { ExecutionMigrationSnapshot };

const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const SESSION_ID_RE = /^[a-zA-Z0-9._-]{4,128}$/;

interface StoredCookie {
	name: string;
	value: string;
	domain: string;
	hostOnly: boolean;
	path: string;
	secure: boolean;
	httpOnly: boolean;
	expiresAt: number; // Infinity for session cookies
}

interface WsLike {
	readyState: number;
	binaryType?: string;
	send(data: unknown): void;
	close(code?: number, reason?: string): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
}

interface WssLike {
	on(
		event: 'connection',
		listener: (
			ws: WsLike,
			req: { url?: string; headers?: Record<string, string | string[] | undefined> },
		) => void,
	): void;
}

interface RemoteHostEnv {
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	userAgentData?: {
		brands?: readonly { brand: string; version: string }[];
		mobile?: boolean;
		platform?: string;
	};
}

const DEFAULT_FALLBACK_UA =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const DEFAULT_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const DOCUMENT_ACCEPT =
	'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';

function firstHeaderValue(
	headers: Record<string, string | string[] | undefined> | undefined,
	name: string,
): string {
	const raw = headers?.[name];
	if (Array.isArray(raw)) return raw[0] ?? '';
	return typeof raw === 'string' ? raw : '';
}

function normalizeRemoteUA(ua: string): string {
	return ua.includes('HeadlessChrome/')
		? ua.replace(/HeadlessChrome\//g, 'Chrome/')
		: ua;
}

function formatAcceptLanguage(
	languages?: readonly string[],
	language?: string,
): string {
	if (Array.isArray(languages) && languages.length > 0) {
		const parts: string[] = [];
		for (let i = 0; i < languages.length; i++) {
			const entry = String(languages[i] || '').trim();
			if (!entry) continue;
			if (i === 0) parts.push(entry);
			else {
				const q = Math.max(0.1, 1 - i * 0.1).toFixed(1);
				parts.push(`${entry};q=${q}`);
			}
		}
		if (parts.length > 0) return parts.join(',');
	}
	if (typeof language === 'string' && language.trim()) {
		const primary = language.trim();
		const base = primary.split('-')[0];
		return base && base !== primary
			? `${primary},${base};q=0.9`
			: primary;
	}
	return '';
}

function deriveSecChPlatform(
	ua: string,
	hintPlatform?: string,
): string {
	if (hintPlatform && hintPlatform.trim()) return hintPlatform.trim();
	if (/\bAndroid\b/i.test(ua)) return 'Android';
	if (/\bWindows\b/i.test(ua)) return 'Windows';
	if (/\bMacintosh|Mac OS X\b/i.test(ua)) return 'macOS';
	if (/\bCrOS\b/i.test(ua)) return 'Chrome OS';
	return 'Linux';
}

function defaultCookiePath(pathname: string): string {
	if (!pathname || !pathname.startsWith('/')) return '/';
	const slash = pathname.lastIndexOf('/');
	if (slash <= 0) return '/';
	return pathname.slice(0, slash);
}

function parseSetCookie(raw: string, requestUrl: URL): StoredCookie | null {
	const parts = raw.split(';');
	const first = parts[0]?.trim() ?? '';
	const eq = first.indexOf('=');
	if (eq <= 0) return null;
	const name = first.slice(0, eq).trim();
	const value = first.slice(eq + 1).trim();
	if (!name) return null;

	const reqHost = requestUrl.hostname.toLowerCase();
	let domain = reqHost;
	let hostOnly = true;
	let path = defaultCookiePath(requestUrl.pathname);
	let secure = false;
	let httpOnly = false;
	let expiresAt = Number.POSITIVE_INFINITY;

	for (let i = 1; i < parts.length; i++) {
		const part = parts[i]?.trim() ?? '';
		if (!part) continue;
		const attrEq = part.indexOf('=');
		const attrName = (attrEq === -1 ? part : part.slice(0, attrEq))
			.trim()
			.toLowerCase();
		const attrVal = attrEq === -1 ? '' : part.slice(attrEq + 1).trim();
		if (attrName === 'domain' && attrVal) {
			const normalized = attrVal.replace(/^\.+/, '').toLowerCase();
			if (
				normalized &&
				(reqHost === normalized || reqHost.endsWith(`.${normalized}`))
			) {
				domain = normalized;
				hostOnly = false;
			}
		} else if (attrName === 'path' && attrVal.startsWith('/')) {
			path = attrVal;
		} else if (attrName === 'max-age') {
			const secs = Number(attrVal);
			if (Number.isFinite(secs)) {
				expiresAt = secs <= 0 ? 0 : Date.now() + secs * 1000;
			}
		} else if (
			attrName === 'expires' &&
			expiresAt === Number.POSITIVE_INFINITY
		) {
			const parsed = Date.parse(attrVal);
			if (Number.isFinite(parsed)) {
				expiresAt = parsed;
			}
		} else if (attrName === 'secure') {
			secure = true;
		} else if (attrName === 'httponly') {
			httpOnly = true;
		}
	}

	return {
		name,
		value,
		domain,
		hostOnly,
		path,
		secure,
		httpOnly,
		expiresAt,
	};
}

function cookieMatchesUrl(
	cookie: StoredCookie,
	url: URL,
	includeHttpOnly: boolean,
): boolean {
	if (!includeHttpOnly && cookie.httpOnly) return false;
	if (cookie.secure && url.protocol !== 'https:' && url.protocol !== 'wss:') {
		return false;
	}
	const host = url.hostname.toLowerCase();
	if (cookie.hostOnly) {
		if (host !== cookie.domain) return false;
	} else if (host !== cookie.domain && !host.endsWith(`.${cookie.domain}`)) {
		return false;
	}
	const pathname = url.pathname || '/';
	if (pathname === cookie.path) return true;
	if (pathname.startsWith(cookie.path)) {
		if (cookie.path.endsWith('/')) return true;
		if (pathname[cookie.path.length] === '/') return true;
	}
	return false;
}

/**
 * Per-session state persisted on the server across WebSocket reconnects:
 * HTTP/DOM cookie jar and per-origin `localStorage` / `sessionStorage`.
 */
export class RemoteSessionState {
	readonly id: string;
	lastAccess = Date.now();
	private readonly cookies = new Map<string, StoredCookie>();
	private readonly localStores = new Map<string, Map<string, string>>();
	private readonly sessionStores = new Map<string, Map<string, string>>();

	constructor(id: string) {
		this.id = id;
	}

	touch(): void {
		this.lastAccess = Date.now();
	}

	applySetCookie(urlStr: string, rawSetCookie: string): void {
		this.touch();
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(urlStr);
		} catch {
			return;
		}
		const cookie = parseSetCookie(rawSetCookie, parsedUrl);
		if (!cookie) return;
		const key = `${cookie.domain}\0${cookie.path}\0${cookie.name}`;
		if (cookie.expiresAt <= Date.now()) {
			this.cookies.delete(key);
		} else {
			this.cookies.set(key, cookie);
		}
	}

	applyResponseHeaders(urlStr: string, headers: Headers): void {
		const getSetCookie = (
			headers as Headers & { getSetCookie?: () => string[] }
		).getSetCookie;
		if (typeof getSetCookie === 'function') {
			for (const value of getSetCookie.call(headers)) {
				this.applySetCookie(urlStr, value);
			}
			return;
		}
		const single = headers.get('set-cookie');
		if (single) this.applySetCookie(urlStr, single);
	}

	private buildCookieHeader(urlStr: string, includeHttpOnly: boolean): string {
		this.touch();
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(urlStr);
		} catch {
			return '';
		}
		const now = Date.now();
		const pairs: string[] = [];
		for (const [key, cookie] of this.cookies) {
			if (cookie.expiresAt <= now) {
				this.cookies.delete(key);
				continue;
			}
			if (cookieMatchesUrl(cookie, parsedUrl, includeHttpOnly)) {
				pairs.push(`${cookie.name}=${cookie.value}`);
			}
		}
		return pairs.join('; ');
	}

	getRequestCookies(urlStr: string): string {
		return this.buildCookieHeader(urlStr, true);
	}

	getDocumentCookies(urlStr: string): string {
		return this.buildCookieHeader(urlStr, false);
	}

	setStorageItem(
		kind: 'local' | 'session',
		origin: string,
		key: string | null,
		value: string | null,
	): void {
		this.touch();
		if (!origin || origin === 'null') return;
		const root = kind === 'local' ? this.localStores : this.sessionStores;
		if (key === null) {
			root.delete(origin);
			return;
		}
		let map = root.get(origin);
		if (value === null) {
			map?.delete(key);
			return;
		}
		if (!map) {
			map = new Map<string, string>();
			root.set(origin, map);
		}
		map.set(key, value);
	}

	getOriginStorage(
		kind: 'local' | 'session',
		origin: string,
	): Record<string, string> {
		this.touch();
		const root = kind === 'local' ? this.localStores : this.sessionStores;
		const map = root.get(origin);
		if (!map || map.size === 0) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of map) out[k] = v;
		return out;
	}
}

export class RemoteSessionStore {
	private readonly sessions = new Map<string, RemoteSessionState>();
	private readonly ttlMs: number;
	private cleanupTimer: ReturnType<typeof setInterval> | null = null;

	constructor(ttlMs = DEFAULT_SESSION_TTL_MS) {
		this.ttlMs = ttlMs;
		this.cleanupTimer = setInterval(
			() => this.prune(),
			Math.min(Math.max(ttlMs / 4, 30_000), 5 * 60_000),
		);
		(this.cleanupTimer as unknown as { unref?: () => void }).unref?.();
	}

	get size(): number {
		return this.sessions.size;
	}

	getOrCreate(sessionId?: string | null): RemoteSessionState {
		const id =
			sessionId && SESSION_ID_RE.test(sessionId)
				? sessionId
				: `rw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
		let state = this.sessions.get(id);
		if (!state) {
			state = new RemoteSessionState(id);
			this.sessions.set(id, state);
		} else {
			state.touch();
		}
		return state;
	}

	prune(now = Date.now()): number {
		let removed = 0;
		for (const [id, state] of this.sessions) {
			if (now - state.lastAccess > this.ttlMs) {
				this.sessions.delete(id);
				removed++;
			}
		}
		return removed;
	}

	dispose(): void {
		if (this.cleanupTimer !== null) {
			clearInterval(this.cleanupTimer);
			this.cleanupTimer = null;
		}
		this.sessions.clear();
	}
}

export interface RemoteWorkerServerOptions {
	store?: RemoteSessionStore;
	fetchImpl?: typeof fetch;
	fetchTimeoutMs?: number;
	ssrSuspendMode?: boolean;
}

function toArrayBuffer(data: unknown): ArrayBuffer | null {
	if (data instanceof ArrayBuffer) return data;
	if (ArrayBuffer.isView(data)) {
		const copy = new Uint8Array(data.byteLength);
		copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
		return copy.buffer;
	}
	return null;
}

function safeOriginOf(urlStr: string): string {
	try {
		return new URL(urlStr).origin;
	} catch {
		return '';
	}
}

/**
 * Attaches the server-side STomp Remote Worker handler to a `ws`
 * `WebSocketServer`. Each connection runs a live `VdomWorkerRuntime` backed by
 * Node `fetch`, Node `WebSocket`, and a persistent `RemoteSessionStore`.
 */
export function attachRemoteWorkerServer(
	wss: WssLike,
	options: RemoteWorkerServerOptions = {},
): RemoteSessionStore {
	const store = options.store ?? new RemoteSessionStore();
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

	wss.on(
		'connection',
		(
			ws: WsLike,
			req: {
				url?: string;
				headers?: Record<string, string | string[] | undefined>;
			},
		) => {
			let sessionId: string | null;
			try {
				const parsed = new URL(req?.url || '/_rw', 'http://127.0.0.1');
				sessionId = parsed.searchParams.get('session');
			} catch {
				sessionId = null;
			}
			const upgradeUserAgent = normalizeRemoteUA(
				firstHeaderValue(req?.headers, 'user-agent'),
			);
			const upgradeAcceptLanguage = firstHeaderValue(
				req?.headers,
				'accept-language',
			);
			const hostEnv: RemoteHostEnv = {};
			const session = store.getOrCreate(sessionId);
		const upstreamSockets = new Map<number, WebSocket>();
		const rafDetector = new RafLoopDetector();
		const migratedTabs = new Set<string>();
		let activeTabId = 'default';
		let activeUrl = 'about:blank';
		let navGeneration = 0;
		let closed = false;

		const sendToClient = (frame: unknown) => {
			if (closed || ws.readyState !== 1 /* OPEN */) return;
			try {
				if (frame instanceof ArrayBuffer) {
					ws.send(new Uint8Array(frame));
				} else if (ArrayBuffer.isView(frame)) {
					ws.send(
						new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength),
					);
				} else {
					ws.send(frame);
				}
			} catch {
				// ignore send failure on closing client socket
			}
		};

		const buildRequestHeaders = (
			urlStr: string,
			rawHeaders?: Record<string, string>,
			kind: 'document' | 'subresource' = 'subresource',
		): Record<string, string> => {
			const headers: Record<string, string> = {};
			const lowerKeys = new Set<string>();
			if (rawHeaders) {
				for (const [k, v] of Object.entries(rawHeaders)) {
					if (v !== undefined && v !== null) {
						headers[k] = String(v);
						lowerKeys.add(k.toLowerCase());
					}
				}
			}
			const setIfMissing = (name: string, value: string) => {
				if (!value || lowerKeys.has(name.toLowerCase())) return;
				headers[name] = value;
				lowerKeys.add(name.toLowerCase());
			};
			if (!lowerKeys.has('cookie')) {
				const jar = session.getRequestCookies(urlStr);
				if (jar) setIfMissing('cookie', jar);
			}
			const ua = normalizeRemoteUA(
				hostEnv.userAgent || upgradeUserAgent || DEFAULT_FALLBACK_UA,
			);
			setIfMissing('user-agent', ua);
			const acceptLang =
				formatAcceptLanguage(hostEnv.languages, hostEnv.language) ||
				upgradeAcceptLanguage ||
				DEFAULT_ACCEPT_LANGUAGE;
			setIfMissing('accept-language', acceptLang);
			setIfMissing(
				'accept',
				kind === 'document' ? DOCUMENT_ACCEPT : '*/*',
			);
			if (kind === 'document') {
				setIfMissing('upgrade-insecure-requests', '1');
				setIfMissing('sec-fetch-dest', 'document');
				setIfMissing('sec-fetch-mode', 'navigate');
				setIfMissing('sec-fetch-user', '?1');
				setIfMissing(
					'sec-fetch-site',
					activeUrl === 'about:blank'
						? 'none'
						: safeOriginOf(urlStr) === safeOriginOf(activeUrl)
							? 'same-origin'
							: 'cross-site',
				);
			} else {
				setIfMissing('sec-fetch-dest', 'empty');
				setIfMissing('sec-fetch-mode', 'cors');
				setIfMissing(
					'sec-fetch-site',
					safeOriginOf(urlStr) &&
						safeOriginOf(urlStr) === safeOriginOf(activeUrl)
						? 'same-origin'
						: 'cross-site',
				);
				if (
					activeUrl.startsWith('http://') ||
					activeUrl.startsWith('https://')
				) {
					setIfMissing('referer', activeUrl);
				}
			}
			const chromeMatch = /Chrome\/(\d+)/.exec(ua);
			if (chromeMatch) {
				const major = chromeMatch[1];
				const brands =
					hostEnv.userAgentData?.brands &&
					hostEnv.userAgentData.brands.length > 0
						? hostEnv.userAgentData.brands
								.map((b) => `"${b.brand}";v="${b.version}"`)
								.join(', ')
						: `"Not/A)Brand";v="8", "Chromium";v="${major}", "Google Chrome";v="${major}"`;
				const mobile =
					typeof hostEnv.userAgentData?.mobile === 'boolean'
						? hostEnv.userAgentData.mobile
						: /\bAndroid\b|\bMobile\b/i.test(ua);
				const platform = deriveSecChPlatform(
					ua,
					hostEnv.userAgentData?.platform,
				);
				setIfMissing('sec-ch-ua', brands);
				setIfMissing('sec-ch-ua-mobile', mobile ? '?1' : '?0');
				setIfMissing('sec-ch-ua-platform', `"${platform}"`);
			}
			return headers;
		};

		const runServerFetch = async (
			urlStr: string,
			init: {
				method?: string;
				headers?: Record<string, string>;
				body?: BodyInit | null;
				kind?: 'document' | 'subresource';
			} = {},
		): Promise<Response> => {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
			try {
				const res = await fetchImpl(urlStr, {
					method: init.method || 'GET',
					headers: buildRequestHeaders(
						urlStr,
						init.headers,
						init.kind ?? 'subresource',
					),
					body: init.body,
					redirect: 'follow',
					signal: controller.signal,
				});
				session.applyResponseHeaders(res.url || urlStr, res.headers);
				return res;
			} finally {
				clearTimeout(timer);
			}
		};

		const handleWsCmd = (payload: Record<string, unknown>) => {
			const action = String(payload.op || payload.action || payload.cmd || '');
			const wsId = Number(payload.wsId ?? payload.socketId ?? payload.id);
			if (!Number.isFinite(wsId)) return;
			const sendWsEvent = (ev: Record<string, unknown>) => {
				if (closed) return;
				runtime.handleMessage(
					encodeWireFrame(WIRE_OP.WS_EVENT, {
						tabId: activeTabId,
						wsId,
						socketId: wsId,
						...ev,
					}),
				);
			};
			if (action === 'ws_open' || action === 'open' || action === 'connect') {
				const wsUrl = String(payload.url || '');
				const protocols = Array.isArray(payload.protocols)
					? payload.protocols.map(String)
					: undefined;
				try {
					const socket = protocols?.length
						? new WebSocket(wsUrl, protocols)
						: new WebSocket(wsUrl);
					socket.binaryType = 'arraybuffer';
					upstreamSockets.set(wsId, socket);
					socket.addEventListener('open', () => {
						sendWsEvent({
							type: 'open',
							protocol: socket.protocol || '',
							extensions: socket.extensions || '',
						});
					});
					socket.addEventListener('message', (ev: MessageEvent) => {
						sendWsEvent({
							type: 'message',
							data: ev.data,
						});
					});
					socket.addEventListener('error', () => {
						sendWsEvent({ type: 'error' });
					});
					socket.addEventListener('close', (ev: CloseEvent) => {
						upstreamSockets.delete(wsId);
						sendWsEvent({
							type: 'close',
							code: ev.code,
							reason: ev.reason,
							wasClean: ev.wasClean,
						});
					});
				} catch (err) {
					sendWsEvent({
						type: 'error',
						error: err instanceof Error ? err.message : String(err),
					});
				}
				return;
			}
			const existing = upstreamSockets.get(wsId);
			if (!existing) return;
			if (action === 'ws_send' || action === 'send') {
				try {
					existing.send(payload.data as string | ArrayBuffer | ArrayBufferView);
				} catch {
					// ignore send on closing socket
				}
			} else if (action === 'ws_close' || action === 'close') {
				upstreamSockets.delete(wsId);
				try {
					existing.close(
						typeof payload.code === 'number' ? payload.code : 1000,
						typeof payload.reason === 'string' ? payload.reason : undefined,
					);
				} catch {
					// already closed
				}
			}
		};

		const workerFetch: typeof fetch = (input, init) => {
			const targetUrl =
				typeof input === 'string'
					? input
					: input instanceof URL
						? input.href
						: input.url;
			const hdrs: Record<string, string> | undefined =
				init?.headers && !(init.headers instanceof Headers)
					? Array.isArray(init.headers)
						? Object.fromEntries(init.headers)
						: (init.headers as Record<string, string>)
					: init?.headers instanceof Headers
						? Object.fromEntries(init.headers.entries())
						: undefined;
			return runServerFetch(targetUrl, {
				method: init?.method,
				headers: hdrs,
				body: init?.body,
			});
		};

		const workerHost = new ServerWorkerHost(
			(ev) => {
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'REMOTE_WORKER_MESSAGE',
						type: 'REMOTE_WORKER_MESSAGE',
						tabId: activeTabId,
						workerId: ev.workerId,
						workerKind: ev.kind,
						data: ev.data,
					}),
				);
			},
			(ev) => {
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'REMOTE_WORKER_ERROR',
						type: 'REMOTE_WORKER_ERROR',
						tabId: activeTabId,
						workerId: ev.workerId,
						workerKind: ev.kind,
						error: ev.error,
					}),
				);
			},
			workerFetch,
		);

		const spawnRemoteWorker = (
			payload: Record<string, unknown>,
			kind: 'worker' | 'service-worker',
		) => {
			const workerId = String(payload.workerId || '');
			const workerUrl = String(payload.url || '');
			if (!workerId) return;
			if (typeof payload.code === 'string') {
				workerHost.spawnWorker(workerId, workerUrl, payload.code, kind);
				return;
			}
			if (!workerUrl) {
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'REMOTE_WORKER_ERROR',
						type: 'REMOTE_WORKER_ERROR',
						tabId: activeTabId,
						workerId,
						workerKind: kind,
						error: 'Missing worker code or url',
					}),
				);
				return;
			}
			void runServerFetch(workerUrl)
				.then(async (res) => {
					if (closed) return;
					if (!res.ok) {
						throw new Error(`Worker fetch failed: HTTP ${res.status}`);
					}
					const code = await res.text();
					if (closed) return;
					workerHost.spawnWorker(workerId, res.url || workerUrl, code, kind);
				})
				.catch((err) => {
					sendToClient(
						encodeWireFrame(WIRE_OP.CUSTOM, {
							kind: 'REMOTE_WORKER_ERROR',
							type: 'REMOTE_WORKER_ERROR',
							tabId: activeTabId,
							workerId,
							workerKind: kind,
							error: err instanceof Error ? err.message : String(err),
						}),
					);
				});
		};

		const emitMigrationSnapshot = (tabId: string, reason: string) => {
			if (closed || migratedTabs.has(tabId)) return;
			const exported = runtime.exportMigrationSnapshot();
			if (!exported) return;
			migratedTabs.add(tabId);

			const origin = safeOriginOf(activeUrl);
			const cookies = session.getDocumentCookies(activeUrl);
			const sessionLocalStorage = origin
				? session.getOriginStorage('local', origin)
				: {};
			const sessionSessionStorage = origin
				? session.getOriginStorage('session', origin)
				: {};
			const mergedLocalStorage: Record<string, string> = {
				...sessionLocalStorage,
				...(exported.state.storage?.localStorage ?? {}),
			};
			const mergedSessionStorage: Record<string, string> = {
				...sessionSessionStorage,
				...(exported.state.storage?.sessionStorage ?? {}),
			};
			const cookieSet = new Set<string>(
				Array.isArray(exported.state.cookies) ? exported.state.cookies : [],
			);
			if (cookies) {
				for (const part of cookies.split(';')) {
					const trimmed = part.trim();
					if (trimmed) cookieSet.add(trimmed);
				}
			}
			exported.state.storage = {
				localStorage: mergedLocalStorage,
				sessionStorage: mergedSessionStorage,
			};
			exported.state.cookies = Array.from(cookieSet);

			const snapshot: ExecutionMigrationSnapshot = {
				url: activeUrl,
				reason,
				html: exported.html,
				state: exported.state,
				cookies,
				localStorage: mergedLocalStorage,
				sessionStorage: mergedSessionStorage,
				executedScripts: exported.state.executedScripts,
				activeWorkers: workerHost.listActive(),
			};

			sendToClient(
				encodeWireFrame(WIRE_OP.CUSTOM, {
					kind: 'MIGRATE_TO_BROWSER',
					type: 'MIGRATE_TO_BROWSER',
					tabId,
					url: activeUrl,
					reason,
					snapshot,
				}),
			);
		};

		const runtime = new VdomWorkerRuntime(
			(frame: unknown) => {
				if (closed) return;
				const buf = toArrayBuffer(frame);
				if (buf) {
					try {
						const decoded = decodeWireFrame(buf);
						if (decoded.opcode === WIRE_OP.WS_CMD && decoded.payload) {
							handleWsCmd(decoded.payload as Record<string, unknown>);
							return;
						}
						if (
							decoded.opcode === WIRE_OP.CUSTOM &&
							decoded.payload &&
							typeof decoded.payload === 'object'
						) {
							const p = decoded.payload as Record<string, unknown>;
							const kind = String(p.kind || p.type || '');
							if (kind === 'COOKIE_CHANGE') {
								if (typeof p.rawCookie === 'string' && p.rawCookie) {
									session.applySetCookie(activeUrl, p.rawCookie);
								}
								sendToClient(buf);
								return;
							}
							if (kind === 'LOCAL_STORAGE_CHANGE') {
								const lsOrigin =
									typeof p.origin === 'string' && p.origin
										? p.origin
										: safeOriginOf(activeUrl);
								session.setStorageItem(
									'local',
									lsOrigin,
									typeof p.key === 'string' ? p.key : null,
									typeof p.value === 'string' ? p.value : null,
								);
								sendToClient(buf);
								return;
							}
							if (kind === 'SESSION_STORAGE_CHANGE') {
								const ssOrigin =
									typeof p.origin === 'string' && p.origin
										? p.origin
										: safeOriginOf(activeUrl);
								session.setStorageItem(
									'session',
									ssOrigin,
									typeof p.key === 'string' ? p.key : null,
									typeof p.value === 'string' ? p.value : null,
								);
								sendToClient(buf);
								return;
							}
							if (kind === 'FETCH_RESOURCE') {
								const requestId = Number(p.requestId);
								const targetUrl = String(p.url || '');
								const method = String(p.method || 'GET').toUpperCase();
								const headers =
									p.headers && typeof p.headers === 'object'
										? (p.headers as Record<string, string>)
										: undefined;
								const body =
									typeof p.body === 'string' || p.body instanceof Uint8Array
										? (p.body as BodyInit)
										: undefined;
								void runServerFetch(targetUrl, { method, headers, body })
									.then(async (res) => {
										if (closed) return;
										if (!res.ok) {
											throw new Error(`HTTP ${res.status} for ${targetUrl}`);
										}
										const text = await res.text();
										if (closed) return;
										runtime.handleMessage(
											encodeWireFrame(WIRE_OP.CUSTOM, {
												kind: 'FETCH_RESOURCE_RESULT',
												type: 'FETCH_RESOURCE_RESULT',
												tabId: activeTabId,
												requestId,
												ok: true,
												text,
											}),
										);
									})
									.catch((err) => {
										if (closed) return;
										runtime.handleMessage(
											encodeWireFrame(WIRE_OP.CUSTOM, {
												kind: 'FETCH_RESOURCE_RESULT',
												type: 'FETCH_RESOURCE_RESULT',
												tabId: activeTabId,
												requestId,
												ok: false,
												error: err instanceof Error ? err.message : String(err),
											}),
										);
									});
								return;
							}
							if (kind === 'FETCH_BINARY_RESOURCE') {
								const requestId = Number(p.requestId);
								const targetUrl = String(p.url || '');
								const method = String(p.method || 'GET').toUpperCase();
								const headers =
									p.headers && typeof p.headers === 'object'
										? (p.headers as Record<string, string>)
										: undefined;
								const body =
									typeof p.body === 'string' || p.body instanceof Uint8Array
										? (p.body as BodyInit)
										: undefined;
								void runServerFetch(targetUrl, { method, headers, body })
									.then(async (res) => {
										if (closed) return;
										const ab = await res.arrayBuffer();
										if (closed) return;
										const hdrObj: Record<string, string> = {};
										res.headers.forEach((val, key) => {
											hdrObj[key.toLowerCase()] = val;
										});
										runtime.handleMessage(
											encodeWireFrame(WIRE_OP.CUSTOM, {
												kind: 'FETCH_BINARY_RESOURCE_RESULT',
												type: 'FETCH_BINARY_RESOURCE_RESULT',
												tabId: activeTabId,
												requestId,
												ok: true,
												status: res.status,
												statusText: res.statusText || 'OK',
												url: res.url || targetUrl,
												headers: hdrObj,
												body: new Uint8Array(ab),
											}),
										);
									})
									.catch((err) => {
										if (closed) return;
										runtime.handleMessage(
											encodeWireFrame(WIRE_OP.CUSTOM, {
												kind: 'FETCH_BINARY_RESOURCE_RESULT',
												type: 'FETCH_BINARY_RESOURCE_RESULT',
												tabId: activeTabId,
												requestId,
												ok: false,
												error: err instanceof Error ? err.message : String(err),
											}),
										);
									});
								return;
							}
							if (kind === 'FETCH_STREAM_ABORT') {
								return;
							}
						}
					} catch {
						// forward unparsed binary frame verbatim
					}
					sendToClient(buf);
					return;
				}
				if (
					frame &&
					typeof frame === 'object' &&
					(frame as Record<string, unknown>).opcode === WIRE_OP.WS_CMD
				) {
					handleWsCmd(frame as Record<string, unknown>);
					return;
				}
				sendToClient(frame);
			},
			{
				useWireFetch: true,
				ssrSuspendMode: options.ssrSuspendMode === true,
				onGuestRaf: (tabId: string) => {
					const effectiveTabId = tabId || activeTabId;
					if (rafDetector.recordRaf(effectiveTabId).triggered) {
						emitMigrationSnapshot(effectiveTabId, 'raf-loop');
					}
				},
			},
		);

		const handleRemoteNavigate = async (payload: Record<string, unknown>) => {
			const tabId = String(payload.tabId || activeTabId);
			const targetUrl = String(payload.url || '');
			const method = String(payload.method || 'GET').toUpperCase();
			const rawHeaders =
				payload.headers && typeof payload.headers === 'object'
					? { ...(payload.headers as Record<string, string>) }
					: {};
			if (
				typeof payload.contentType === 'string' &&
				payload.contentType &&
				!Object.keys(rawHeaders).some((k) => k.toLowerCase() === 'content-type')
			) {
				rawHeaders['content-type'] = payload.contentType;
			}
			const body =
				typeof payload.body === 'string' || payload.body instanceof Uint8Array
					? (payload.body as BodyInit)
					: undefined;
			const myGen = ++navGeneration;
			activeTabId = tabId;
			rafDetector.reset(tabId);
			migratedTabs.delete(tabId);
			for (const sock of upstreamSockets.values()) {
				try {
					sock.close(1001, 'navigate');
				} catch {
					// ignore socket close errors during navigation
				}
			}
			upstreamSockets.clear();
			workerHost.dispose();
			sendToClient(
				encodeWireFrame(WIRE_OP.CUSTOM, {
					kind: 'LOAD_STATE',
					tabId,
					loading: true,
				}),
			);
			try {
				const res = await runServerFetch(targetUrl, {
					method,
					headers: rawHeaders,
					body,
					kind: 'document',
				});
				if (closed || myGen !== navGeneration) return;
				const finalUrl = res.url || targetUrl;
				activeUrl = finalUrl;
				const origin = safeOriginOf(finalUrl);
				const html = await res.text();
				if (closed || myGen !== navGeneration) return;
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'URL_CHANGE',
						tabId,
						url: finalUrl,
						replace: finalUrl !== targetUrl,
					}),
				);
				runtime.handleMessage(
					encodeWireFrame(WIRE_OP.LOAD_HTML, {
						tabId,
						url: finalUrl,
						html,
						initialCookies: session.getDocumentCookies(finalUrl),
						initialLocalStorage: origin
							? session.getOriginStorage('local', origin)
							: {},
					}),
				);
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'LOAD_STATE',
						tabId,
						loading: false,
					}),
				);
			} catch (err) {
				if (closed || myGen !== navGeneration) return;
				sendToClient(
					encodeWireFrame(WIRE_OP.ERROR, {
						tabId,
						message: err instanceof Error ? err.message : String(err),
					}),
				);
				sendToClient(
					encodeWireFrame(WIRE_OP.CUSTOM, {
						kind: 'LOAD_STATE',
						tabId,
						loading: false,
					}),
				);
			}
		};

		ws.on('message', (raw: unknown) => {
			if (closed) return;
			session.touch();
			const buf = toArrayBuffer(raw);
			if (!buf) return;
			try {
				const decoded = decodeWireFrame(buf);
				if (
					decoded.opcode === WIRE_OP.INIT &&
					decoded.payload &&
					typeof decoded.payload === 'object'
				) {
					const p = decoded.payload as Record<string, unknown>;
					if (typeof p.tabId === 'string' && p.tabId) activeTabId = p.tabId;
					if (typeof p.url === 'string' && p.url) activeUrl = p.url;
					if (p.hostEnv && typeof p.hostEnv === 'object') {
						const incoming = p.hostEnv as RemoteHostEnv;
						if (typeof incoming.userAgent === 'string' && incoming.userAgent) {
							hostEnv.userAgent = normalizeRemoteUA(incoming.userAgent);
						}
						if (typeof incoming.language === 'string' && incoming.language) {
							hostEnv.language = incoming.language;
						}
						if (Array.isArray(incoming.languages)) {
							hostEnv.languages = incoming.languages.map(String);
						}
						if (typeof incoming.platform === 'string' && incoming.platform) {
							hostEnv.platform = incoming.platform;
						}
						if (
							incoming.userAgentData &&
							typeof incoming.userAgentData === 'object'
						) {
							hostEnv.userAgentData = incoming.userAgentData;
						}
					}
					const origin = safeOriginOf(activeUrl);
					const seeded = {
						...p,
						initialCookies:
							session.getDocumentCookies(activeUrl) ||
							(typeof p.initialCookies === 'string' ? p.initialCookies : ''),
						initialLocalStorage: origin
							? {
									...(p.initialLocalStorage &&
									typeof p.initialLocalStorage === 'object'
										? (p.initialLocalStorage as Record<string, string>)
										: {}),
									...session.getOriginStorage('local', origin),
								}
							: p.initialLocalStorage,
					};
					runtime.handleMessage(encodeWireFrame(WIRE_OP.INIT, seeded));
					return;
				}
				if (
					decoded.opcode === WIRE_OP.CUSTOM &&
					decoded.payload &&
					typeof decoded.payload === 'object'
				) {
					const p = decoded.payload as Record<string, unknown>;
					const kind = String(p.kind || p.type || '');
					if (kind === 'REMOTE_NAVIGATE') {
						void handleRemoteNavigate(p);
						return;
					}
					if (kind === 'REMOTE_WORKER_SPAWN') {
						spawnRemoteWorker(p, 'worker');
						return;
					}
					if (kind === 'REMOTE_WORKER_POST') {
						workerHost.postToWorker(String(p.workerId || ''), p.data);
						return;
					}
					if (kind === 'REMOTE_WORKER_TERMINATE') {
						workerHost.terminateWorker(String(p.workerId || ''));
						return;
					}
					if (kind === 'REMOTE_SW_REGISTER') {
						spawnRemoteWorker(p, 'service-worker');
						return;
					}
					if (kind === 'REMOTE_SW_POST') {
						workerHost.postToWorker(String(p.workerId || ''), p.data);
						return;
					}
				}
			} catch {
				// pass frame straight through to runtime
			}
			runtime.handleMessage(buf);
		});

		ws.on('close', () => {
			closed = true;
			workerHost.dispose();
			rafDetector.clear();
			migratedTabs.clear();
			for (const sock of upstreamSockets.values()) {
				try {
					sock.close(1000, 'client closed');
				} catch {
					// already closed
				}
			}
			upstreamSockets.clear();
			try {
				runtime.handleMessage(
					encodeWireFrame(WIRE_OP.DISPOSE, { tabId: activeTabId }),
				);
			} catch {
				// ignore dispose failure
			}
		});
	});

	return store;
}
