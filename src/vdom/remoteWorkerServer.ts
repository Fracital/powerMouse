import {
	RafLoopDetector,
	ServerWorkerHost,
	type ExecutionMigrationSnapshot,
} from './smartOffload';
import { initVdomCoreWasm } from './vdomCoreWasm';
import { VdomWorkerRuntime } from './vdomWorker';
import { decodeWireFrame, encodeWireFrame, WIRE_OP } from './WireProtocol';

export { initVdomCoreWasm, RafLoopDetector, ServerWorkerHost };
export type { ExecutionMigrationSnapshot };

function peekWireOpcode(buf: ArrayBuffer): number {
	if (buf.byteLength < 12) return -1;
	const bytes = new Uint8Array(buf);
	if (bytes[0] !== 0x53 || bytes[1] !== 0x57) return -1;
	return bytes[4];
}

function formatFetchError(err: unknown): string {
	const base = err instanceof Error ? err.message : String(err);
	const cause = (err as { cause?: unknown })?.cause;
	if (!cause) return base;
	const code = (cause as { code?: unknown })?.code;
	const causeMsg = cause instanceof Error ? cause.message : String(cause);
	if (code && causeMsg && !base.includes(String(code))) {
		return `${base} (${String(code)}: ${causeMsg})`;
	}
	if (causeMsg && causeMsg !== base && !base.includes(causeMsg)) {
		return `${base} (${causeMsg})`;
	}
	return base;
}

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
			req: {
				url?: string;
				headers?: Record<string, string | string[] | undefined>;
			},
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
		return base && base !== primary ? `${primary},${base};q=0.9` : primary;
	}
	return '';
}

function deriveSecChPlatform(ua: string, hintPlatform?: string): string {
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
	private readonly maxSessions: number;
	private cleanupTimer: ReturnType<typeof setInterval> | null = null;

	constructor(ttlMs = DEFAULT_SESSION_TTL_MS, maxSessions = 128) {
		this.ttlMs = ttlMs;
		this.maxSessions = Math.max(1, maxSessions);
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
			while (this.sessions.size >= this.maxSessions) {
				let oldestId: string | null = null;
				let oldestAccess = Infinity;
				for (const [sid, s] of this.sessions) {
					if (s.lastAccess < oldestAccess) {
						oldestAccess = s.lastAccess;
						oldestId = sid;
					}
				}
				if (oldestId === null) break;
				this.sessions.delete(oldestId);
			}
			state = new RemoteSessionState(id);
			this.sessions.set(id, state);
		} else {
			state.touch();
		}
		return state;
	}

	evictIdle(maxIdleMs: number, now = Date.now()): number {
		let removed = 0;
		for (const [id, state] of this.sessions) {
			if (now - state.lastAccess > maxIdleMs) {
				this.sessions.delete(id);
				removed++;
			}
		}
		return removed;
	}

	prune(now = Date.now()): number {
		return this.evictIdle(this.ttlMs, now);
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
	proxyUrl?: string;
	rafLoopWindowMs?: number;
	rafLoopThreshold?: number;
	rafLoopMinDurationMs?: number;
	rafLoopMaxGapMs?: number;
	maxConnections?: number;
	idleConnectionMs?: number;
}

interface NodeProcessLike {
	env?: Record<string, string | undefined>;
	getBuiltinModule?: (name: string) => unknown;
}

interface NodeBufferStatic {
	from(
		data: string,
		encoding?: string,
	): Uint8Array & {
		toString(encoding?: string): string;
		byteLength: number;
		length: number;
		[index: number]: number;
	};
	from(
		data: ArrayBufferLike | ArrayLike<number>,
		byteOffset?: number,
		length?: number,
	): Uint8Array & {
		toString(encoding?: string): string;
		byteLength: number;
		length: number;
		[index: number]: number;
	};
	alloc(size: number): Uint8Array & {
		writeUInt16BE(value: number, offset: number): void;
		length: number;
	};
	concat(
		list: readonly Uint8Array[],
		totalLength?: number,
	): Uint8Array & {
		length: number;
		byteLength: number;
		toString(encoding?: string): string;
	};
}

interface NodeSocketLike {
	write(data: Uint8Array | string): void;
	read(size?: number): Uint8Array | null;
	unshift(chunk: Uint8Array): void;
	destroy(err?: Error): void;
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
	off(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeIncomingMessageLike {
	statusCode?: number;
	statusMessage?: string;
	headers: Record<string, string | string[] | undefined>;
	on(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeClientRequestLike {
	write(data: Uint8Array): void;
	end(): void;
	destroy(err?: Error): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeHttpModLike {
	request(
		options: Record<string, unknown>,
		cb: (res: NodeIncomingMessageLike) => void,
	): NodeClientRequestLike;
}

function getNodeProcess(): NodeProcessLike | null {
	const proc = (globalThis as { process?: NodeProcessLike }).process;
	return proc && typeof proc === 'object' ? proc : null;
}

function getNodeBuffer(): NodeBufferStatic {
	const buf = (globalThis as { Buffer?: NodeBufferStatic }).Buffer;
	if (!buf) throw new Error('Node Buffer is unavailable');
	return buf;
}

function getNodeBuiltin<T>(name: string): T {
	const proc = getNodeProcess();
	const mod = proc?.getBuiltinModule?.(name);
	if (!mod) throw new Error(`Node builtin module unavailable: ${name}`);
	return mod as T;
}

function readSocketBytes(
	socket: NodeSocketLike,
	count: number,
	signal?: AbortSignal | null,
): Promise<Uint8Array> {
	const Buf = getNodeBuffer();
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let total = 0;
		const cleanup = () => {
			socket.off('readable', onReadable);
			socket.off('error', onError);
			socket.off('close', onClose);
			signal?.removeEventListener('abort', onAbort);
		};
		const onAbort = () => {
			cleanup();
			socket.destroy();
			reject(new Error('Proxy request aborted'));
		};
		const onError = (...args: unknown[]) => {
			cleanup();
			reject(args[0] instanceof Error ? args[0] : new Error(String(args[0])));
		};
		const onClose = () => {
			cleanup();
			reject(new Error('Proxy socket closed unexpectedly'));
		};
		const onReadable = () => {
			while (total < count) {
				const need = count - total;
				const buf = socket.read(need);
				if (!buf) break;
				chunks.push(buf);
				total += buf.byteLength;
			}
			if (total >= count) {
				cleanup();
				resolve(chunks.length === 1 ? chunks[0] : Buf.concat(chunks, total));
			}
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		socket.on('readable', onReadable);
		socket.on('error', onError);
		socket.on('close', onClose);
		onReadable();
	});
}

function connectTcp(
	host: string,
	port: number,
	useTls: boolean,
	signal?: AbortSignal | null,
): Promise<NodeSocketLike> {
	const netMod = getNodeBuiltin<{
		connect(opts: { host: string; port: number }): NodeSocketLike;
	}>('node:net');
	const tlsMod = getNodeBuiltin<{
		connect(opts: {
			host?: string;
			port?: number;
			socket?: NodeSocketLike;
			servername?: string;
		}): NodeSocketLike;
	}>('node:tls');
	return new Promise((resolve, reject) => {
		const socket = useTls
			? tlsMod.connect({ host, port, servername: host })
			: netMod.connect({ host, port });
		const cleanup = () => {
			socket.off(useTls ? 'secureConnect' : 'connect', onConnect);
			socket.off('error', onError);
			signal?.removeEventListener('abort', onAbort);
		};
		const onAbort = () => {
			cleanup();
			socket.destroy();
			reject(new Error('Proxy connect aborted'));
		};
		const onError = (...args: unknown[]) => {
			cleanup();
			socket.destroy();
			reject(args[0] instanceof Error ? args[0] : new Error(String(args[0])));
		};
		const onConnect = () => {
			cleanup();
			resolve(socket);
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		socket.once(useTls ? 'secureConnect' : 'connect', onConnect);
		socket.once('error', onError);
	});
}

const PROXY_HANDSHAKE_TIMEOUT_MS = 5_000;

function createHandshakeSignal(
	parentSignal?: AbortSignal | null,
	timeoutMs = PROXY_HANDSHAKE_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
	const ctrl = new AbortController();
	const onParentAbort = () => ctrl.abort(parentSignal?.reason);
	if (parentSignal) {
		if (parentSignal.aborted) {
			ctrl.abort(parentSignal.reason);
		} else {
			parentSignal.addEventListener('abort', onParentAbort, { once: true });
		}
	}
	const timer = setTimeout(() => {
		ctrl.abort(new Error('Proxy connect timed out'));
	}, timeoutMs);
	const cleanup = () => {
		clearTimeout(timer);
		parentSignal?.removeEventListener('abort', onParentAbort);
	};
	return { signal: ctrl.signal, cleanup };
}

async function openSocks5Tunnel(
	proxy: URL,
	targetHost: string,
	targetPort: number,
	parentSignal?: AbortSignal | null,
): Promise<NodeSocketLike> {
	const Buf = getNodeBuffer();
	const proxyPort = Number(proxy.port || 1080);
	const hs = createHandshakeSignal(parentSignal);
	const signal = hs.signal;
	let socket: NodeSocketLike | null = null;
	try {
		socket = await connectTcp(proxy.hostname, proxyPort, false, signal);
		const user = proxy.username ? decodeURIComponent(proxy.username) : '';
		const pass = proxy.password ? decodeURIComponent(proxy.password) : '';
		const hasAuth = user.length > 0 || pass.length > 0;
		const greeting = hasAuth
			? Buf.from([0x05, 0x02, 0x00, 0x02])
			: Buf.from([0x05, 0x01, 0x00]);
		socket.write(greeting);
		const methodResp = await readSocketBytes(socket, 2, signal);
		if (methodResp[0] !== 0x05) {
			throw new Error(`Invalid SOCKS5 version: ${methodResp[0]}`);
		}
		if (methodResp[1] === 0x02) {
			const uBuf = Buf.from(user, 'utf8');
			const pBuf = Buf.from(pass, 'utf8');
			const authReq = Buf.concat([
				Buf.from([0x01, uBuf.byteLength]),
				uBuf,
				Buf.from([pBuf.byteLength]),
				pBuf,
			]);
			socket.write(authReq);
			const authResp = await readSocketBytes(socket, 2, signal);
			if (authResp[1] !== 0x00) {
				throw new Error('SOCKS5 authentication failed');
			}
		} else if (methodResp[1] !== 0x00) {
			throw new Error(`Unsupported SOCKS5 auth method: ${methodResp[1]}`);
		}
		const hostBuf = Buf.from(targetHost, 'utf8');
		if (hostBuf.byteLength > 255) {
			throw new Error('Target host too long for SOCKS5');
		}
		const portBuf = Buf.alloc(2);
		portBuf.writeUInt16BE(targetPort, 0);
		socket.write(
			Buf.concat([
				Buf.from([0x05, 0x01, 0x00, 0x03, hostBuf.byteLength]),
				hostBuf,
				portBuf,
			]),
		);
		const head = await readSocketBytes(socket, 4, signal);
		if (head[0] !== 0x05 || head[1] !== 0x00) {
			throw new Error(`SOCKS5 CONNECT failed with code ${head[1]}`);
		}
		const atyp = head[3];
		if (atyp === 0x01) {
			await readSocketBytes(socket, 6, signal);
		} else if (atyp === 0x04) {
			await readSocketBytes(socket, 18, signal);
		} else if (atyp === 0x03) {
			const lenBuf = await readSocketBytes(socket, 1, signal);
			await readSocketBytes(socket, lenBuf[0] + 2, signal);
		} else {
			throw new Error(`Invalid SOCKS5 address type: ${atyp}`);
		}
		return socket;
	} catch (err) {
		socket?.destroy();
		throw err;
	} finally {
		hs.cleanup();
	}
}

async function openHttpConnectTunnel(
	proxy: URL,
	targetHost: string,
	targetPort: number,
	parentSignal?: AbortSignal | null,
): Promise<NodeSocketLike> {
	const Buf = getNodeBuffer();
	const proxyUseTls = proxy.protocol === 'https:';
	const proxyPort = Number(proxy.port || (proxyUseTls ? 443 : 80));
	const hs = createHandshakeSignal(parentSignal);
	const signal = hs.signal;
	let socket: NodeSocketLike | null = null;
	try {
		socket = await connectTcp(proxy.hostname, proxyPort, proxyUseTls, signal);
		const activeSocket = socket;
		const authHeader =
			proxy.username || proxy.password
				? `Proxy-Authorization: Basic ${Buf.from(
						`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
					).toString('base64')}\r\n`
				: '';
		const authority = targetHost.includes(':')
			? `[${targetHost}]:${targetPort}`
			: `${targetHost}:${targetPort}`;
		activeSocket.write(
			`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authHeader}Connection: keep-alive\r\n\r\n`,
		);
		const headerText = await new Promise<string>((resolve, reject) => {
			let acc = '';
			const cleanup = () => {
				activeSocket.off('data', onData);
				activeSocket.off('error', onError);
				activeSocket.off('close', onClose);
				signal.removeEventListener('abort', onAbort);
			};
			const onAbort = () => {
				cleanup();
				reject(new Error('HTTP CONNECT aborted'));
			};
			const onError = (...args: unknown[]) => {
				cleanup();
				reject(args[0] instanceof Error ? args[0] : new Error(String(args[0])));
			};
			const onClose = () => {
				cleanup();
				reject(new Error('HTTP CONNECT proxy closed unexpectedly'));
			};
			const onData = (...args: unknown[]) => {
				const chunk = args[0] as Uint8Array;
				acc += Buf.from(
					chunk.buffer,
					chunk.byteOffset,
					chunk.byteLength,
				).toString('latin1');
				const endIdx = acc.indexOf('\r\n\r\n');
				if (endIdx !== -1) {
					const rest = acc.slice(endIdx + 4);
					cleanup();
					if (rest.length > 0) {
						activeSocket.unshift(Buf.from(rest, 'latin1'));
					}
					resolve(acc.slice(0, endIdx));
				} else if (acc.length > 32_768) {
					cleanup();
					reject(new Error('HTTP CONNECT response header too large'));
				}
			};
			signal.addEventListener('abort', onAbort, { once: true });
			activeSocket.on('data', onData);
			activeSocket.on('error', onError);
			activeSocket.on('close', onClose);
		});
		const statusLine = headerText.split('\r\n', 1)[0] || '';
		const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/i.exec(statusLine);
		const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
		if (statusCode < 200 || statusCode >= 300) {
			throw new Error(`HTTP CONNECT failed: ${statusLine || 'no status'}`);
		}
		return activeSocket;
	} catch (err) {
		socket?.destroy();
		throw err;
	} finally {
		hs.cleanup();
	}
}

function normalizeInitHeaders(headers?: HeadersInit): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) return out;
	if (headers instanceof Headers) {
		headers.forEach((value, key) => {
			out[key] = value;
		});
	} else if (Array.isArray(headers)) {
		for (const [key, value] of headers) {
			out[key] = value;
		}
	} else {
		for (const [key, value] of Object.entries(headers)) {
			if (value !== undefined && value !== null) {
				out[key] = String(value);
			}
		}
	}
	return out;
}

function bodyInitToBuffer(body?: BodyInit | null): Uint8Array | undefined {
	if (body === undefined || body === null) return undefined;
	const Buf = getNodeBuffer();
	if (typeof body === 'string') return Buf.from(body, 'utf8');
	if (body instanceof ArrayBuffer) return Buf.from(body);
	if (ArrayBuffer.isView(body)) {
		return Buf.from(body.buffer, body.byteOffset, body.byteLength);
	}
	if (body instanceof URLSearchParams) {
		return Buf.from(body.toString(), 'utf8');
	}
	return undefined;
}

function decodeContentEncoding(
	raw: Uint8Array,
	contentEncoding: string | undefined,
): Uint8Array {
	const enc = (contentEncoding || '').toLowerCase().trim();
	if (!enc || enc === 'identity' || raw.byteLength === 0) return raw;
	const zlibMod = getNodeBuiltin<{
		gunzipSync(data: Uint8Array): Uint8Array;
		inflateSync(data: Uint8Array): Uint8Array;
		brotliDecompressSync(data: Uint8Array): Uint8Array;
	}>('node:zlib');
	try {
		if (enc === 'gzip' || enc === 'x-gzip') return zlibMod.gunzipSync(raw);
		if (enc === 'deflate') return zlibMod.inflateSync(raw);
		if (enc === 'br') return zlibMod.brotliDecompressSync(raw);
	} catch {
		// Return original bytes if upstream lied about Content-Encoding.
	}
	return raw;
}

/**
 * Zero-dependency fetch implementation supporting `socks5://`, `socks5h://`,
 * `http://`, and `https://` upstream proxies over Node built-in sockets.
 */
export function createProxiedFetch(proxyUrl: string): typeof fetch {
	const proxy = new URL(proxyUrl);
	const isSocks = proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:';
	const isHttp = proxy.protocol === 'http:' || proxy.protocol === 'https:';
	if (!isSocks && !isHttp) {
		throw new Error(`Unsupported proxy protocol: ${proxy.protocol}`);
	}

	const doSingleRequest = async (
		urlStr: string,
		init?: RequestInit,
	): Promise<Response> => {
		const Buf = getNodeBuffer();
		const target = new URL(urlStr);
		const isTargetHttps = target.protocol === 'https:';
		const targetPort = Number(target.port || (isTargetHttps ? 443 : 80));
		const method = (init?.method || 'GET').toUpperCase();
		const headers = normalizeInitHeaders(init?.headers);
		const hasAcceptEncoding = Object.keys(headers).some(
			(k) => k.toLowerCase() === 'accept-encoding',
		);
		if (!hasAcceptEncoding) {
			headers['accept-encoding'] = 'gzip, deflate, br';
		}
		const bodyBuf = bodyInitToBuffer(init?.body);
		if (
			bodyBuf &&
			!Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')
		) {
			headers['content-length'] = String(bodyBuf.byteLength);
		}
		const signal = init?.signal ?? undefined;
		const tlsMod = getNodeBuiltin<{
			connect(opts: {
				socket: NodeSocketLike;
				servername: string;
			}): NodeSocketLike;
		}>('node:tls');

		let tunnelSocket: NodeSocketLike | null = null;
		let useDirectHttpProxy = false;
		if (isSocks) {
			const rawSock = await openSocks5Tunnel(
				proxy,
				target.hostname,
				targetPort,
				signal,
			);
			tunnelSocket = isTargetHttps
				? tlsMod.connect({ socket: rawSock, servername: target.hostname })
				: rawSock;
		} else if (isTargetHttps) {
			const rawSock = await openHttpConnectTunnel(
				proxy,
				target.hostname,
				targetPort,
				signal,
			);
			tunnelSocket = tlsMod.connect({
				socket: rawSock,
				servername: target.hostname,
			});
		} else {
			useDirectHttpProxy = true;
			if (proxy.username || proxy.password) {
				headers['proxy-authorization'] = `Basic ${Buf.from(
					`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
				).toString('base64')}`;
			}
		}

		const reqOpts: Record<string, unknown> = useDirectHttpProxy
			? {
					host: proxy.hostname,
					port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
					method,
					path: target.href,
					headers: { ...headers, host: target.host },
					agent: false,
				}
			: {
					host: target.hostname,
					port: targetPort,
					method,
					path: `${target.pathname}${target.search}`,
					headers: { ...headers, host: target.host },
					agent: false,
					createConnection: () => tunnelSocket!,
				};

		const modName =
			useDirectHttpProxy && proxy.protocol === 'https:'
				? 'node:https'
				: useDirectHttpProxy
					? 'node:http'
					: isTargetHttps
						? 'node:https'
						: 'node:http';
		const mod = getNodeBuiltin<NodeHttpModLike>(modName);

		return new Promise<Response>((resolve, reject) => {
			const req = mod.request(reqOpts, (res) => {
				const chunks: Uint8Array[] = [];
				res.on('data', (...args: unknown[]) => {
					chunks.push(args[0] as Uint8Array);
				});
				res.on('error', (...args: unknown[]) => {
					reject(
						args[0] instanceof Error ? args[0] : new Error(String(args[0])),
					);
				});
				res.on('end', () => {
					const status = res.statusCode || 502;
					const statusText = res.statusMessage || '';
					const outHeaders = new Headers();
					for (const [k, v] of Object.entries(res.headers)) {
						if (v === undefined) continue;
						const lower = k.toLowerCase();
						if (lower === 'transfer-encoding' || lower === 'connection') {
							continue;
						}
						if (Array.isArray(v)) {
							for (const item of v) outHeaders.append(k, item);
						} else {
							outHeaders.set(k, v);
						}
					}
					const rawBody = chunks.length === 1 ? chunks[0] : Buf.concat(chunks);
					const encodingHeader =
						outHeaders.get('content-encoding') || undefined;
					const decoded =
						status === 204 || status === 304 || method === 'HEAD'
							? null
							: decodeContentEncoding(rawBody, encodingHeader);
					if (decoded !== null && encodingHeader) {
						outHeaders.delete('content-encoding');
						outHeaders.set('content-length', String(decoded.byteLength));
					}
					const response = new Response(
						decoded ? new Uint8Array(decoded) : null,
						{ status, statusText, headers: outHeaders },
					);
					try {
						Object.defineProperty(response, 'url', {
							value: target.href,
							configurable: true,
						});
					} catch {
						// ignore non-configurable url
					}
					resolve(response);
				});
			});
			const onAbort = () => {
				req.destroy(new Error('Proxy request aborted'));
			};
			if (signal) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener('abort', onAbort, { once: true });
				req.once('close', () => signal.removeEventListener('abort', onAbort));
			}
			req.once('error', (...args: unknown[]) => {
				tunnelSocket?.destroy();
				reject(args[0] instanceof Error ? args[0] : new Error(String(args[0])));
			});
			if (bodyBuf) req.write(bodyBuf);
			req.end();
		});
	};

	const proxiedFetch: typeof fetch = async (input, init) => {
		let currentUrl =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const redirectMode = init?.redirect || 'follow';
		let currentMethod = (init?.method || 'GET').toUpperCase();
		const currentHeaders = normalizeInitHeaders(init?.headers);
		let currentBody = init?.body;
		for (let hop = 0; hop < 10; hop++) {
			const res = await doSingleRequest(currentUrl, {
				...init,
				method: currentMethod,
				headers: currentHeaders,
				body: currentBody,
				redirect: 'manual',
			});
			const location = res.headers.get('location');
			if (
				redirectMode === 'follow' &&
				location &&
				res.status >= 300 &&
				res.status < 400
			) {
				currentUrl = new URL(location, currentUrl).href;
				if (
					res.status === 303 ||
					((res.status === 301 || res.status === 302) &&
						currentMethod === 'POST')
				) {
					currentMethod = 'GET';
					currentBody = undefined;
					delete currentHeaders['content-length'];
					delete currentHeaders['content-type'];
				}
				continue;
			}
			return res;
		}
		throw new Error('Too many redirects');
	};
	return proxiedFetch;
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
	const procEnv = getNodeProcess()?.env ?? {};
	const proxyUrl = (
		options.proxyUrl ??
		procEnv.STOMP_REMOTE_PROXY ??
		procEnv.HTTPS_PROXY ??
		procEnv.https_proxy ??
		procEnv.HTTP_PROXY ??
		procEnv.http_proxy ??
		procEnv.ALL_PROXY ??
		procEnv.all_proxy ??
		''
	).trim();
	const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const idleConnectionMs = options.idleConnectionMs ?? 180_000;
	let proxyDeadUntil = 0;
	const rawProxiedFetch = proxyUrl ? createProxiedFetch(proxyUrl) : null;
	const fetchImpl: typeof fetch =
		options.fetchImpl ??
		(rawProxiedFetch
			? async (input, init) => {
					const now = Date.now();
					if (now < proxyDeadUntil) {
						return globalThis.fetch(input, init);
					}
					try {
						const res = await rawProxiedFetch(input, init);
						proxyDeadUntil = 0;
						return res;
					} catch (err) {
						if (init?.signal?.aborted) {
							throw err;
						}
						const msg = err instanceof Error ? err.message : String(err);
						const code = (err as { code?: unknown })?.code;
						if (
							code === 'ECONNREFUSED' ||
							code === 'ECONNRESET' ||
							code === 'EHOSTUNREACH' ||
							code === 'ETIMEDOUT' ||
							/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|Proxy socket closed|HTTP CONNECT aborted|HTTP CONNECT failed|Proxy connect|SOCKS5/i.test(
								msg,
							)
						) {
							// Circuit-breaker: skip dead proxy for 30s so subresources don't stall.
							proxyDeadUntil = Date.now() + 30_000;
							const fallbackCtrl = new AbortController();
							const fallbackTimer = setTimeout(
								() => fallbackCtrl.abort(),
								fetchTimeoutMs,
							);
							const onCallerAbort = () => fallbackCtrl.abort();
							init?.signal?.addEventListener('abort', onCallerAbort, {
								once: true,
							});
							try {
								return await globalThis.fetch(input, {
									...init,
									signal: fallbackCtrl.signal,
								});
							} finally {
								clearTimeout(fallbackTimer);
								init?.signal?.removeEventListener('abort', onCallerAbort);
							}
						}
						throw err;
					}
				}
			: globalThis.fetch);

	// Single shared idle-connection reaper instead of one setInterval per socket.
	const activeSockets = new Set<{
		ws: WsLike;
		getLastActivity: () => number;
		isClosed: () => boolean;
	}>();
	const closeIdleSockets = (maxIdleMs: number): number => {
		const now = Date.now();
		let closedCount = 0;
		for (const entry of activeSockets) {
			if (entry.isClosed()) {
				activeSockets.delete(entry);
				continue;
			}
			if (now - entry.getLastActivity() >= maxIdleMs) {
				activeSockets.delete(entry);
				try {
					entry.ws.close(1000, 'memory-pressure');
				} catch {
					// ignore close error on stale socket
				}
				closedCount++;
			}
		}
		return closedCount;
	};
	(
		store as RemoteSessionStore & {
			closeIdleSockets?: (maxIdleMs: number) => number;
		}
	).closeIdleSockets = closeIdleSockets;
	const sharedIdleTimer = setInterval(
		() => {
			const now = Date.now();
			for (const entry of activeSockets) {
				if (entry.isClosed()) {
					activeSockets.delete(entry);
					continue;
				}
				if (now - entry.getLastActivity() > idleConnectionMs) {
					activeSockets.delete(entry);
					try {
						entry.ws.close(1000, 'idle-timeout');
					} catch {
						// ignore close error on stale socket
					}
				}
			}
		},
		Math.min(Math.max(Math.floor(idleConnectionMs / 4), 10_000), 60_000),
	);
	(sharedIdleTimer as unknown as { unref?: () => void }).unref?.();
	(wss as unknown as { on: (ev: string, fn: () => void) => void }).on(
		'close',
		() => clearInterval(sharedIdleTimer),
	);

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
			const rafDetector = new RafLoopDetector(
				options.rafLoopWindowMs,
				options.rafLoopThreshold,
				options.rafLoopMinDurationMs,
				options.rafLoopMaxGapMs,
			);
			const migratedTabs = new Set<string>();
			let activeTabId = 'default';
			let activeUrl = 'about:blank';
			let navGeneration = 0;
			let closed = false;
			let lastActivityAt = Date.now();
			let activeNavController: AbortController | null = null;
			const socketEntry = {
				ws,
				getLastActivity: () => lastActivityAt,
				isClosed: () => closed,
			};
			activeSockets.add(socketEntry);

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
				kind: 'document' | 'iframe' | 'subresource' = 'subresource',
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
					kind === 'document' || kind === 'iframe' ? DOCUMENT_ACCEPT : '*/*',
				);
				if (kind === 'document' || kind === 'iframe') {
					setIfMissing('upgrade-insecure-requests', '1');
					setIfMissing(
						'sec-fetch-dest',
						kind === 'iframe' ? 'iframe' : 'document',
					);
					setIfMissing('sec-fetch-mode', 'navigate');
					if (kind === 'document') {
						setIfMissing('sec-fetch-user', '?1');
					}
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

			let adblockActive = false;

			const injectRemoteAdblockScript = (
				html: string,
				script: string,
			): string => {
				const trimmed = script.trim();
				if (!trimmed) return html;
				const nullSafe = trimmed
					.replace(
						/const e=window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent;/g,
						'const e=window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client?.userAgent;',
					)
					.replace(
						/window\.ytcfg\.data_\.INNERTUBE_CONTEXT\.client\.userAgent=([^;,}]+)/g,
						'if(window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client)window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent=$1',
					);
				const safe = nullSafe.replace(/<\/script/gi, '<\\/script');
				const tag = `<script data-stomp-adblock="1">(() => {\n${safe}\n})();</script>`;
				const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
				if (headMatch) {
					const idx = headMatch.index + headMatch[0].length;
					return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
				}
				const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
				if (htmlMatch) {
					const idx = htmlMatch.index + htmlMatch[0].length;
					return `${html.slice(0, idx)}${tag}${html.slice(idx)}`;
				}
				return `${tag}${html}`;
			};

			const isYouTubePlayerUrl = (urlStr: string): boolean => {
				try {
					const parsed = new URL(urlStr);
					return (
						/(^|\.)youtube\.com$/i.test(parsed.hostname) &&
						parsed.pathname.startsWith('/youtubei/v1/player')
					);
				} catch {
					return false;
				}
			};

			const stripYouTubeAdFieldsFromResponse = async (
				res: Response,
			): Promise<Response> => {
				try {
					const text = await res.text();
					const data = JSON.parse(text) as Record<string, unknown>;
					if (data && typeof data === 'object' && !Array.isArray(data)) {
						delete data.adPlacements;
						delete data.playerAds;
						delete data.adSlots;
						const nextHeaders = new Headers(res.headers);
						nextHeaders.delete('content-length');
						nextHeaders.delete('content-encoding');
						return new Response(JSON.stringify(data), {
							status: res.status,
							statusText: res.statusText,
							headers: nextHeaders,
						});
					}
					return new Response(text, {
						status: res.status,
						statusText: res.statusText,
						headers: res.headers,
					});
				} catch {
					return res;
				}
			};

			const runServerFetch = async (
				urlStr: string,
				init: {
					method?: string;
					headers?: Record<string, string>;
					body?: BodyInit | null;
					kind?: 'document' | 'iframe' | 'subresource';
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
						body:
							init.method === 'GET' || init.method === 'HEAD'
								? undefined
								: init.body,
						redirect: 'follow',
						signal: controller.signal,
					});
					const finalUrl = res.url || urlStr;
					session.applyResponseHeaders(finalUrl, res.headers);
					if (adblockActive && isYouTubePlayerUrl(finalUrl)) {
						return await stripYouTubeAdFieldsFromResponse(res);
					}
					return res;
				} finally {
					clearTimeout(timer);
				}
			};

			const handleWsCmd = (payload: Record<string, unknown>) => {
				const action = String(
					payload.op || payload.action || payload.cmd || '',
				);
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
						existing.send(
							payload.data as string | ArrayBuffer | ArrayBufferView,
						);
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
						const op = peekWireOpcode(buf);
						if (op === WIRE_OP.WS_CMD || op === WIRE_OP.CUSTOM) {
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
													throw new Error(
														`HTTP ${res.status} for ${targetUrl}`,
													);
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
														error: formatFetchError(err),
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
														error: formatFetchError(err),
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
				const navOrigin = safeOriginOf(targetUrl);
				if (typeof payload.adblockEnabled === 'boolean') {
					adblockActive = payload.adblockEnabled;
				} else if (
					typeof payload.adblockScript === 'string' &&
					payload.adblockScript.trim().length > 0
				) {
					adblockActive = true;
				}
				const adblockScript =
					typeof payload.adblockScript === 'string'
						? payload.adblockScript
						: '';
				if (
					typeof payload.initialCookies === 'string' &&
					payload.initialCookies
				) {
					for (const part of payload.initialCookies.split(';')) {
						const trimmed = part.trim();
						if (trimmed && trimmed.includes('=')) {
							session.applySetCookie(targetUrl, trimmed);
						}
					}
				}
				if (
					navOrigin &&
					payload.initialLocalStorage &&
					typeof payload.initialLocalStorage === 'object' &&
					!Array.isArray(payload.initialLocalStorage)
				) {
					for (const [k, v] of Object.entries(
						payload.initialLocalStorage as Record<string, unknown>,
					)) {
						if (typeof v === 'string') {
							session.setStorageItem('local', navOrigin, k, v);
						}
					}
				}
				const method = String(payload.method || 'GET').toUpperCase();
				const rawHeaders =
					payload.headers && typeof payload.headers === 'object'
						? { ...(payload.headers as Record<string, string>) }
						: {};
				if (
					typeof payload.contentType === 'string' &&
					payload.contentType &&
					!Object.keys(rawHeaders).some(
						(k) => k.toLowerCase() === 'content-type',
					)
				) {
					rawHeaders['content-type'] = payload.contentType;
				}
				const body =
					typeof payload.body === 'string' || payload.body instanceof Uint8Array
						? (payload.body as BodyInit)
						: undefined;
				const myGen = ++navGeneration;
				activeNavController?.abort();
				activeNavController = new AbortController();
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
				const childFrame = Boolean(payload.childFrame);
				const referer =
					typeof payload.referer === 'string' ? payload.referer.trim() : '';
				if (
					referer &&
					!Object.keys(rawHeaders).some((k) => k.toLowerCase() === 'referer')
				) {
					rawHeaders.referer = referer;
				}
				try {
					const res = await runServerFetch(targetUrl, {
						method,
						headers: rawHeaders,
						body,
						kind: childFrame ? 'iframe' : 'document',
					});
					if (closed || myGen !== navGeneration) return;
					const rawFinalUrl = res.url || targetUrl;
					const hashIdx = targetUrl.indexOf('#');
					const finalUrl =
						hashIdx !== -1 && !rawFinalUrl.includes('#')
							? `${rawFinalUrl}${targetUrl.slice(hashIdx)}`
							: rawFinalUrl;
					activeUrl = finalUrl;
					const origin = safeOriginOf(finalUrl);
					const rawHtml = await res.text();
					const html =
						adblockActive && adblockScript
							? injectRemoteAdblockScript(rawHtml, adblockScript)
							: rawHtml;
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
				} catch (err) {
					if (closed || myGen !== navGeneration) return;
					const errMsg = formatFetchError(err);
					sendToClient(
						encodeWireFrame(WIRE_OP.ERROR, {
							tabId,
							message: errMsg,
						}),
					);
					const esc = (s: string) =>
						s
							.replace(/&/g, '&amp;')
							.replace(/</g, '&lt;')
							.replace(/>/g, '&gt;')
							.replace(/"/g, '&quot;');
					runtime.handleMessage(
						encodeWireFrame(WIRE_OP.LOAD_HTML, {
							tabId,
							url: targetUrl,
							html: `<!doctype html><html><head><title>Navigation Failed</title><style>body{font-family:system-ui,sans-serif;background:#18181b;color:#f4f4f5;margin:0;padding:48px 32px}h1{font-size:20px;margin:0 0 12px}code{display:block;background:#27272a;padding:12px 16px;border-radius:8px;color:#fda4af;word-break:break-word}</style></head><body><h1>Could not load ${esc(targetUrl)}</h1><code>${esc(errMsg)}</code></body></html>`,
							initialCookies: '',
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
				lastActivityAt = Date.now();
				session.touch();
				const buf = toArrayBuffer(raw);
				if (!buf) return;
				const inOp = peekWireOpcode(buf);
				if (inOp === WIRE_OP.DISPOSE) {
					runtime.handleMessage(buf);
					try {
						ws.close(1000, 'disposed');
					} catch {
						// ignore close error on disposed socket
					}
					return;
				}
				if (inOp === WIRE_OP.INIT || inOp === WIRE_OP.CUSTOM) {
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
								if (
									typeof incoming.userAgent === 'string' &&
									incoming.userAgent
								) {
									hostEnv.userAgent = normalizeRemoteUA(incoming.userAgent);
								}
								if (
									typeof incoming.language === 'string' &&
									incoming.language
								) {
									hostEnv.language = incoming.language;
								}
								if (Array.isArray(incoming.languages)) {
									hostEnv.languages = incoming.languages.map(String);
								}
								if (
									typeof incoming.platform === 'string' &&
									incoming.platform
								) {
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
									(typeof p.initialCookies === 'string'
										? p.initialCookies
										: ''),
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
				}
				runtime.handleMessage(buf);
			});

			ws.on('close', () => {
				closed = true;
				activeSockets.delete(socketEntry);
				activeNavController?.abort();
				activeNavController = null;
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
		},
	);

	return store;
}
