// Shared local network stack for STomp, holyWisp, and vibeOS:
// - Runtime manifest discovery (runtime.json across OS paths + liveness checks)
// - holyWisp /_hw/ control API client (Bearer auth)
// - UnifiedHostsTable (precedence: vibeos > holywisp > os) + hosts file parser
// - LoopbackRouter for shared IPv4/IPv6 loopback listener dispatch

export interface HolyWispRuntimeManifest {
	v: 1;
	pid: number;
	version: string;
	ws_url?: string;
	wt_url?: string;
	http_url?: string;
	control_url?: string;
	auth_token?: string;
	capabilities?: string[];
}

export interface DiscoveredHolyWispRuntime {
	manifest: HolyWispRuntimeManifest;
	source: 'env-url' | 'env-file' | 'runtime-file';
	manifestPath: string | null;
	wsUrl: string | null;
	wtUrl: string | null;
	httpUrl: string | null;
	controlUrl: string | null;
	authToken: string | null;
	healthy: boolean;
}

export interface DiscoverHolyWispOptions {
	env?: Record<string, string | undefined>;
	platform?: string;
	homeDir?: string;
	timeoutMs?: number;
	fetch?: typeof globalThis.fetch;
	isPidAlive?: (pid: number) => boolean;
	readFile?: (filePath: string) => string | null;
	checkHealth?: boolean;
	checkPid?: boolean;
}

export interface HolyWispInfo {
	version?: string;
	pid?: number;
	ws_url?: string;
	wt_url?: string;
	http_url?: string;
	control_url?: string;
	capabilities?: string[];
	[key: string]: unknown;
}

export interface HolyWispHostEntry {
	host: string;
	ip: string;
	source?: string;
}

export interface HolyWispListenerEntry {
	id?: string;
	proto: string;
	ip: string;
	port: number;
	owner?: string;
	[key: string]: unknown;
}

export type HostSource = 'vibeos' | 'holywisp' | 'os';

export interface UnifiedHostRecord {
	host: string;
	ip: string;
	source: HostSource;
}

export type LoopbackProto = 'tcp' | 'udp' | 'http';
export type LoopbackBindIp = '127.0.0.1' | '::1' | '0.0.0.0' | '::';

export interface LoopbackHttpRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: Uint8Array;
}

export type LoopbackHttpHandler = (
	req: LoopbackHttpRequest,
) => Promise<Response | null> | Response | null;

export interface LoopbackBindOptions {
	proto: LoopbackProto;
	ip: LoopbackBindIp;
	port: number;
	reuseAddr?: boolean;
	exclusiveAddrUse?: boolean;
	owner?: string;
	httpHandler?: LoopbackHttpHandler;
	onConnect?: (conn: unknown) => void;
}

export interface LoopbackBinding {
	id: string;
	proto: LoopbackProto;
	ip: LoopbackBindIp;
	port: number;
	reuseAddr: boolean;
	exclusiveAddrUse: boolean;
	owner?: string;
	httpHandler?: LoopbackHttpHandler;
	onConnect?: (conn: unknown) => void;
}

export interface LoopbackListenerInfo {
	id: string;
	proto: LoopbackProto;
	ip: LoopbackBindIp;
	port: number;
	reuseAddr: boolean;
	exclusiveAddrUse: boolean;
	owner?: string;
}

interface NodeProcessLike {
	env: Record<string, string | undefined>;
	platform?: string;
	kill?(pid: number, signal?: number | string): boolean;
	getBuiltinModule?(id: string): unknown;
}

interface NodeFsLike {
	existsSync(path: string): boolean;
	readFileSync(path: string, encoding: 'utf8'): string;
}

interface NodeOsLike {
	platform(): string;
	homedir(): string;
}

function getNodeProcess(): NodeProcessLike | null {
	const proc = (globalThis as { process?: NodeProcessLike }).process;
	return proc ?? null;
}

function tryGetBuiltin<T>(id: string): T | null {
	try {
		const proc = getNodeProcess();
		if (!proc || typeof proc.getBuiltinModule !== 'function') return null;
		const mod = proc.getBuiltinModule(id) as T | undefined;
		return mod ?? null;
	} catch {
		return null;
	}
}

function defaultEnv(): Record<string, string | undefined> {
	return getNodeProcess()?.env ?? {};
}

function defaultPlatform(): string {
	const osMod = tryGetBuiltin<NodeOsLike>('node:os');
	if (osMod) return osMod.platform();
	return getNodeProcess()?.platform ?? 'linux';
}

function defaultHomeDir(env: Record<string, string | undefined>): string {
	const osMod = tryGetBuiltin<NodeOsLike>('node:os');
	if (osMod) {
		try {
			return osMod.homedir();
		} catch {
			// Fall back to env vars.
		}
	}
	return env.HOME || env.USERPROFILE || '';
}

function stripTrailingSlashes(path: string): string {
	let end = path.length;
	while (end > 0) {
		const c = path.charCodeAt(end - 1);
		if (c === 47 || c === 92) end--;
		else break;
	}
	return end === path.length ? path : path.slice(0, end);
}

function stripSlashes(path: string): string {
	let start = 0;
	let end = path.length;
	while (start < end) {
		const c = path.charCodeAt(start);
		if (c === 47 || c === 92) start++;
		else break;
	}
	while (end > start) {
		const c = path.charCodeAt(end - 1);
		if (c === 47 || c === 92) end--;
		else break;
	}
	return start === 0 && end === path.length ? path : path.slice(start, end);
}

function joinPath(platform: string, ...parts: string[]): string {
	const sep = platform === 'win32' ? '\\' : '/';
	let out = '';
	let hasAny = false;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (!part) continue;
		if (!hasAny) {
			out = stripTrailingSlashes(part);
			hasAny = true;
		} else {
			out += sep + stripSlashes(part);
		}
	}
	return out;
}

/**
 * Returns candidate paths for `holywisp/runtime.json` in priority order
 * for the given platform and environment.
 */
export function getHolyWispRuntimeCandidates(
	options: {
		env?: Record<string, string | undefined>;
		platform?: string;
		homeDir?: string;
	} | null = {},
): string[] {
	const opts = options ?? {};
	const env = opts.env ?? defaultEnv();
	const platform = opts.platform ?? defaultPlatform();
	const home = opts.homeDir ?? defaultHomeDir(env);
	const out: string[] = [];

	const envFile = env.HOLYWISP_RUNTIME_FILE?.trim();
	if (envFile) {
		out.push(envFile);
	}

	if (platform === 'darwin') {
		if (home) {
			out.push(
				joinPath(
					platform,
					home,
					'Library',
					'Application Support',
					'holywisp',
					'runtime.json',
				),
			);
		}
	} else if (platform === 'win32') {
		const localAppData =
			env.LOCALAPPDATA?.trim() ||
			(home ? joinPath(platform, home, 'AppData', 'Local') : '');
		if (localAppData) {
			out.push(joinPath(platform, localAppData, 'holywisp', 'runtime.json'));
		}
	} else {
		// Linux / POSIX / vibeOS
		const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
		if (xdgRuntime) {
			out.push(joinPath(platform, xdgRuntime, 'holywisp', 'runtime.json'));
		}
		out.push('/run/holywisp/runtime.json');
		if (home) {
			out.push(
				joinPath(platform, home, '.local', 'state', 'holywisp', 'runtime.json'),
			);
		}
	}

	const unique: string[] = [];
	for (let i = 0; i < out.length; i++) {
		const p = out[i];
		if (unique.indexOf(p) === -1) unique.push(p);
	}
	return unique;
}

function defaultReadFile(filePath: string): string | null {
	const fsMod = tryGetBuiltin<NodeFsLike>('node:fs');
	if (!fsMod) return null;
	try {
		if (!fsMod.existsSync(filePath)) return null;
		return fsMod.readFileSync(filePath, 'utf8');
	} catch {
		return null;
	}
}

export function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	const proc = getNodeProcess();
	if (!proc || typeof proc.kill !== 'function') return true;
	try {
		proc.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as { code?: string } | null)?.code;
		// EPERM means the process exists but belongs to another user.
		return code === 'EPERM';
	}
}

function fastCanonicalSchemeEnd(rawUrl: string): number {
	const len = rawUrl.length;
	let hostStart = 0;
	let scheme = 0; // 1=http, 2=https, 3=ws, 4=wss
	const c0 = len > 6 ? rawUrl.charCodeAt(0) : 0;
	if (
		c0 === 119 &&
		rawUrl.charCodeAt(1) === 115 &&
		rawUrl.charCodeAt(2) === 115 &&
		rawUrl.charCodeAt(3) === 58 &&
		rawUrl.charCodeAt(4) === 47 &&
		rawUrl.charCodeAt(5) === 47
	) {
		hostStart = 6;
		scheme = 4;
	} else if (
		c0 === 119 &&
		rawUrl.charCodeAt(1) === 115 &&
		rawUrl.charCodeAt(2) === 58 &&
		rawUrl.charCodeAt(3) === 47 &&
		rawUrl.charCodeAt(4) === 47
	) {
		hostStart = 5;
		scheme = 3;
	} else if (
		c0 === 104 &&
		len > 8 &&
		rawUrl.charCodeAt(1) === 116 &&
		rawUrl.charCodeAt(2) === 116 &&
		rawUrl.charCodeAt(3) === 112
	) {
		if (
			rawUrl.charCodeAt(4) === 115 &&
			rawUrl.charCodeAt(5) === 58 &&
			rawUrl.charCodeAt(6) === 47 &&
			rawUrl.charCodeAt(7) === 47
		) {
			hostStart = 8;
			scheme = 2;
		} else if (
			rawUrl.charCodeAt(4) === 58 &&
			rawUrl.charCodeAt(5) === 47 &&
			rawUrl.charCodeAt(6) === 47
		) {
			hostStart = 7;
			scheme = 1;
		}
	}
	if (!scheme) return 0;
	let end = hostStart;
	let lastDot = hostStart - 1;
	let hasDash = false;
	while (end < len) {
		const c = rawUrl.charCodeAt(end);
		if (c === 47 || c === 63 || c === 35) break;
		if (c === 46) lastDot = end;
		else if (c === 45) hasDash = true;
		else if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) return 0;
		end++;
	}
	if (end <= hostStart || lastDot + 1 >= end) return 0;
	const tld0 = rawUrl.charCodeAt(lastDot + 1);
	if (tld0 < 97 || tld0 > 122) return 0;
	if (hasDash) {
		const xn = rawUrl.indexOf('xn--', hostStart);
		if (xn !== -1 && xn < end) return 0;
	}
	if (end > 0xfffff) return 0;
	return scheme * 0x100000 + end;
}

function deriveHttpUrlFromWispUrl(rawUrl: string): string | null {
	const packed = fastCanonicalSchemeEnd(rawUrl);
	if (packed) {
		const scheme = (packed / 0x100000) | 0;
		const end = packed & 0xfffff;
		if (scheme === 3) return `http://${rawUrl.slice(5, end)}`;
		if (scheme === 4) return `https://${rawUrl.slice(6, end)}`;
		return end === rawUrl.length ? rawUrl : rawUrl.slice(0, end);
	}
	if (!rawUrl || rawUrl.indexOf(':') === -1) return null;
	try {
		const u = new URL(rawUrl);
		if (u.protocol === 'ws:') return `http://${u.host}`;
		if (u.protocol === 'wss:') return `https://${u.host}`;
		if (u.protocol === 'http:' || u.protocol === 'https:') {
			return u.origin;
		}
	} catch {
		// Invalid URL.
	}
	return null;
}

function deriveWsUrlFromHttpUrl(rawUrl: string): string | null {
	const packed = fastCanonicalSchemeEnd(rawUrl);
	if (packed) {
		const scheme = (packed / 0x100000) | 0;
		const end = packed & 0xfffff;
		if (scheme === 1) return `ws://${rawUrl.slice(7, end)}/wisp/`;
		if (scheme === 2) return `wss://${rawUrl.slice(8, end)}/wisp/`;
		return rawUrl;
	}
	if (!rawUrl || rawUrl.indexOf(':') === -1) return null;
	try {
		const u = new URL(rawUrl);
		if (u.protocol === 'http:') {
			return `ws://${u.host}/wisp/`;
		}
		if (u.protocol === 'https:') {
			return `wss://${u.host}/wisp/`;
		}
		if (u.protocol === 'ws:' || u.protocol === 'wss:') {
			return rawUrl;
		}
	} catch {
		// Invalid URL.
	}
	return null;
}

async function probeHealth(
	httpUrl: string,
	timeoutMs: number,
	fetchFn: typeof globalThis.fetch,
): Promise<boolean> {
	let end = httpUrl.length;
	while (end > 0 && httpUrl.charCodeAt(end - 1) === 47) end--;
	const base = end === httpUrl.length ? httpUrl : httpUrl.slice(0, end);
	const controller =
		typeof AbortController === 'function' ? new AbortController() : null;
	const safeTimeout =
		Number.isFinite(timeoutMs) && timeoutMs > 0
			? Math.min(timeoutMs, 0x7fffffff)
			: 1500;
	const timer = controller
		? setTimeout(() => controller.abort(), safeTimeout)
		: null;
	try {
		const res = await fetchFn(`${base}/health`, {
			method: 'GET',
			signal: controller?.signal,
		});
		return res.ok;
	} catch {
		return false;
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

function parseRuntimeManifest(raw: string): HolyWispRuntimeManifest | null {
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== 'object') return null;
		if (parsed.v !== 1) return null;
		if (typeof parsed.pid !== 'number' || !Number.isFinite(parsed.pid)) {
			return null;
		}
		if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
			return null;
		}
		return {
			v: 1,
			pid: parsed.pid,
			version: parsed.version,
			ws_url: typeof parsed.ws_url === 'string' ? parsed.ws_url : undefined,
			wt_url: typeof parsed.wt_url === 'string' ? parsed.wt_url : undefined,
			http_url:
				typeof parsed.http_url === 'string' ? parsed.http_url : undefined,
			control_url:
				typeof parsed.control_url === 'string' ? parsed.control_url : undefined,
			auth_token:
				typeof parsed.auth_token === 'string' ? parsed.auth_token : undefined,
			capabilities: Array.isArray(parsed.capabilities)
				? parsed.capabilities.filter((c): c is string => typeof c === 'string')
				: undefined,
		};
	} catch {
		return null;
	}
}

/**
 * Discovers a running local `holyWisp` runtime via `HOLYWISP_URL`,
 * `HOLYWISP_RUNTIME_FILE`, or OS-standard `runtime.json` locations.
 * Verifies PID liveness and `GET <http_url>/health` so stale manifests
 * are ignored cleanly.
 */
export async function discoverHolyWispRuntime(
	options: DiscoverHolyWispOptions | null = {},
): Promise<DiscoveredHolyWispRuntime | null> {
	const opts = options ?? {};
	const env = opts.env ?? defaultEnv();
	const timeoutMs = opts.timeoutMs ?? 800;
	const fetchFn = opts.fetch ?? globalThis.fetch;
	const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
	const readFile = opts.readFile ?? defaultReadFile;
	const checkHealth = opts.checkHealth !== false;
	const checkPid = opts.checkPid !== false;

	const envUrl = env.HOLYWISP_URL?.trim();
	if (envUrl) {
		const httpUrl = deriveHttpUrlFromWispUrl(envUrl);
		const wsUrl = deriveWsUrlFromHttpUrl(envUrl);
		const authToken = env.HOLYWISP_AUTH_TOKEN?.trim() || null;
		const healthy =
			!checkHealth || !httpUrl || typeof fetchFn !== 'function'
				? true
				: await probeHealth(httpUrl, timeoutMs, fetchFn);
		if (!healthy) {
			return null;
		}
		const manifest: HolyWispRuntimeManifest = {
			v: 1,
			pid: 0,
			version: 'env',
			ws_url: wsUrl ?? undefined,
			http_url: httpUrl ?? undefined,
			control_url: httpUrl ?? undefined,
			auth_token: authToken ?? undefined,
		};
		return {
			manifest,
			source: 'env-url',
			manifestPath: null,
			wsUrl,
			wtUrl: null,
			httpUrl,
			controlUrl: httpUrl,
			authToken,
			healthy,
		};
	}

	const envFile = env.HOLYWISP_RUNTIME_FILE?.trim();
	const candidates = getHolyWispRuntimeCandidates({
		env,
		platform: opts.platform,
		homeDir: opts.homeDir,
	});

	for (const candidate of candidates) {
		const raw = readFile(candidate);
		if (!raw) continue;
		const manifest = parseRuntimeManifest(raw);
		if (!manifest) continue;

		if (checkPid && manifest.pid > 0 && !isPidAlive(manifest.pid)) {
			continue;
		}

		const httpUrl =
			manifest.http_url ??
			(manifest.control_url
				? deriveHttpUrlFromWispUrl(manifest.control_url)
				: null) ??
			(manifest.ws_url ? deriveHttpUrlFromWispUrl(manifest.ws_url) : null);

		const healthy =
			!checkHealth || !httpUrl || typeof fetchFn !== 'function'
				? true
				: await probeHealth(httpUrl, timeoutMs, fetchFn);
		if (!healthy) {
			continue;
		}

		const controlUrl = manifest.control_url ?? httpUrl;
		const wsUrl =
			manifest.ws_url ?? (httpUrl ? deriveWsUrlFromHttpUrl(httpUrl) : null);

		return {
			manifest,
			source: envFile && candidate === envFile ? 'env-file' : 'runtime-file',
			manifestPath: candidate,
			wsUrl,
			wtUrl: manifest.wt_url ?? null,
			httpUrl,
			controlUrl,
			authToken: manifest.auth_token ?? null,
			healthy,
		};
	}

	return null;
}

export interface HolyWispControlClientOptions {
	baseUrl: string;
	authToken?: string | null;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
}

/**
 * Client for the holyWisp `/_hw/` control API with Bearer token authentication.
 */
export class HolyWispControlClient {
	readonly baseUrl: string;
	readonly authToken: string | null;
	readonly timeoutMs: number;
	readonly #fetch: typeof globalThis.fetch;

	constructor(options: HolyWispControlClientOptions) {
		let end = options.baseUrl.length;
		while (end > 0 && options.baseUrl.charCodeAt(end - 1) === 47) end--;
		const trimmed =
			end === options.baseUrl.length
				? options.baseUrl
				: options.baseUrl.slice(0, end);
		this.baseUrl = trimmed.endsWith('/_hw') ? trimmed.slice(0, -4) : trimmed;
		this.authToken = options.authToken?.trim() || null;
		this.timeoutMs = options.timeoutMs ?? 5000;
		const f = options.fetch ?? globalThis.fetch;
		if (typeof f !== 'function') {
			throw new Error('fetch is required for HolyWispControlClient');
		}
		this.#fetch = f;
	}

	async #request<T>(
		path: string,
		init: { method: string; body?: unknown },
	): Promise<T> {
		const headers: Record<string, string> = {
			accept: 'application/json',
		};
		if (this.authToken) {
			headers.authorization = `Bearer ${this.authToken}`;
		}
		let serializedBody: string | undefined;
		if (init.body !== undefined) {
			headers['content-type'] = 'application/json';
			serializedBody = JSON.stringify(init.body);
		}
		const controller =
			typeof AbortController === 'function' ? new AbortController() : null;
		const safeTimeout =
			Number.isFinite(this.timeoutMs) && this.timeoutMs > 0
				? Math.min(this.timeoutMs, 0x7fffffff)
				: 1500;
		const timer = controller
			? setTimeout(() => controller.abort(), safeTimeout)
			: null;
		try {
			const res = await this.#fetch(`${this.baseUrl}${path}`, {
				method: init.method,
				headers,
				body: serializedBody,
				signal: controller?.signal,
			});
			if (!res.ok) {
				const errText = await res.text().catch(() => '');
				throw new Error(
					`holyWisp control API ${init.method} ${path} failed (${res.status}): ${errText || res.statusText}`,
				);
			}
			const text = await res.text();
			if (!text.trim()) return {} as T;
			return JSON.parse(text) as T;
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	async getInfo(): Promise<HolyWispInfo> {
		return await this.#request<HolyWispInfo>('/_hw/info', { method: 'GET' });
	}

	async listHosts(): Promise<HolyWispHostEntry[]> {
		const data = await this.#request<
			HolyWispHostEntry[] | { hosts?: HolyWispHostEntry[] }
		>('/_hw/hosts', { method: 'GET' });
		if (Array.isArray(data)) return data;
		return Array.isArray(data.hosts) ? data.hosts : [];
	}

	async upsertHost(
		host: string,
		ip: string,
		source?: string,
	): Promise<HolyWispHostEntry | { ok: boolean }> {
		const body: Record<string, string> = { host, ip };
		if (source) body.source = source;
		return await this.#request<HolyWispHostEntry | { ok: boolean }>(
			'/_hw/hosts',
			{ method: 'POST', body },
		);
	}

	async deleteHost(host: string): Promise<{ ok: boolean; deleted?: boolean }> {
		return await this.#request<{ ok: boolean; deleted?: boolean }>(
			`/_hw/hosts/${encodeURIComponent(host)}`,
			{ method: 'DELETE' },
		);
	}

	async listListeners(): Promise<HolyWispListenerEntry[]> {
		const data = await this.#request<
			HolyWispListenerEntry[] | { listeners?: HolyWispListenerEntry[] }
		>('/_hw/listeners', { method: 'GET' });
		if (Array.isArray(data)) return data;
		return Array.isArray(data.listeners) ? data.listeners : [];
	}
}

export function normalizeHostname(host: string): string {
	let h = host.trim().toLowerCase();
	if (h.startsWith('[') && h.endsWith(']')) {
		h = h.slice(1, -1);
	}
	if (h.endsWith('.')) {
		h = h.slice(0, -1);
	}
	return h;
}

function isIpv4Loopback(ip: string): boolean {
	const len = ip.length;
	let pos = 0;
	for (let i = 0; i < 4; i++) {
		let digits = 0;
		let val = 0;
		while (pos < len) {
			const c = ip.charCodeAt(pos);
			if (c < 48 || c > 57) break;
			if (++digits > 3) return false;
			val = val * 10 + (c - 48);
			pos++;
		}
		if (digits === 0 || val > 255) return false;
		if (i === 0 && val !== 127) return false;
		if (i < 3) {
			if (pos >= len || ip.charCodeAt(pos) !== 46) return false;
			pos++;
		}
	}
	return pos === len;
}

/**
 * Classifies whether a hostname or IP literal refers to loopback
 * (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`, `::ffff:127.0.0.0/8`).
 */
export function isLoopbackHost(host: string): boolean {
	if (host === 'localhost' || host === '127.0.0.1' || host === '::1')
		return true;
	const h = normalizeHostname(host);
	if (!h) return false;
	if (h === 'localhost' || h.endsWith('.localhost')) return true;
	if (h.length >= 9 && h.charCodeAt(0) === 49 && isIpv4Loopback(h)) return true;
	if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
	if (h.startsWith('::ffff:')) {
		return isIpv4Loopback(h.slice('::ffff:'.length));
	}
	return false;
}

/**
 * Parses an `/etc/hosts` or Windows hosts file into `{ host, ip }` pairs.
 */
export function parseHostsFile(
	text: string,
): Array<{ host: string; ip: string }> {
	const results: Array<{ host: string; ip: string }> = [];
	const textLen = text.length;
	let lineStart = 0;
	while (lineStart <= textLen) {
		const nl = text.indexOf('\n', lineStart);
		const rawEnd = nl === -1 ? textLen : nl;
		const lineEnd =
			rawEnd > lineStart && text.charCodeAt(rawEnd - 1) === 13
				? rawEnd - 1
				: rawEnd;
		const nextStart = nl === -1 ? textLen + 1 : nl + 1;
		const hashIdx = text.indexOf('#', lineStart);
		const end = hashIdx !== -1 && hashIdx < lineEnd ? hashIdx : lineEnd;
		let pos = lineStart;
		while (pos < end) {
			const c = text.charCodeAt(pos);
			if (c !== 32 && (c < 9 || c > 13)) break;
			pos++;
		}
		if (pos >= end) {
			lineStart = nextStart;
			continue;
		}
		let hasNonAscii = false;
		for (let i = pos; i < end; i++) {
			if (text.charCodeAt(i) > 127) {
				hasNonAscii = true;
				break;
			}
		}
		if (hasNonAscii) {
			const line = text.slice(pos, end).trim();
			if (!line) {
				lineStart = nextStart;
				continue;
			}
			const tokens = line.split(/\s+/);
			if (tokens.length < 2) {
				lineStart = nextStart;
				continue;
			}
			const ip = tokens[0].trim();
			if (ip) {
				for (let i = 1; i < tokens.length; i++) {
					const host = normalizeHostname(tokens[i]);
					if (!host) continue;
					results.push({ host, ip });
				}
			}
			lineStart = nextStart;
			continue;
		}
		let ipEnd = pos;
		while (ipEnd < end) {
			const c = text.charCodeAt(ipEnd);
			if (c === 32 || (c >= 9 && c <= 13)) break;
			ipEnd++;
		}
		const ip = text.slice(pos, ipEnd);
		pos = ipEnd;
		while (pos < end) {
			while (pos < end) {
				const c = text.charCodeAt(pos);
				if (c !== 32 && (c < 9 || c > 13)) break;
				pos++;
			}
			if (pos >= end) break;
			let tokEnd = pos;
			while (tokEnd < end) {
				const c = text.charCodeAt(tokEnd);
				if (c === 32 || (c >= 9 && c <= 13)) break;
				tokEnd++;
			}
			const host = normalizeHostname(text.slice(pos, tokEnd));
			pos = tokEnd;
			if (!host) continue;
			results.push({ host, ip });
		}
		lineStart = nextStart;
	}
	return results;
}

export function getSystemHostsPath(
	platform: string = defaultPlatform(),
	env: Record<string, string | undefined> = defaultEnv(),
): string {
	if (platform === 'win32') {
		const sysRoot = env.SystemRoot?.trim() || 'C:\\Windows';
		return `${stripTrailingSlashes(sysRoot)}\\System32\\drivers\\etc\\hosts`;
	}
	return '/etc/hosts';
}

export function readSystemHostsFile(
	options: {
		platform?: string;
		env?: Record<string, string | undefined>;
		path?: string;
	} | null = {},
): Array<{ host: string; ip: string }> {
	const opts = options ?? {};
	const filePath = opts.path ?? getSystemHostsPath(opts.platform, opts.env);
	const text = defaultReadFile(filePath);
	if (!text) return [];
	return parseHostsFile(text);
}

const HOST_SOURCE_PRECEDENCE: readonly HostSource[] = [
	'vibeos',
	'holywisp',
	'os',
];

/**
 * Unified hosts table merging `vibeos`, `holywisp`, and `os` entries with
 * deterministic precedence: `vibeos` > `holywisp` > `os`.
 * Tracks a monotonically increasing `version` counter on every mutation.
 */
export class UnifiedHostsTable {
	readonly #layers: Record<HostSource, Map<string, string>> = {
		vibeos: new Map(),
		holywisp: new Map(),
		os: new Map(),
	};
	#version = 0;

	get version(): number {
		return this.#version;
	}

	set(host: string, ip: string, source: HostSource = 'vibeos'): void {
		const normHost = normalizeHostname(host);
		const normIp = ip.trim();
		if (!normHost || !normIp) return;
		this.#layers[source].set(normHost, normIp);
		this.#version++;
	}

	delete(host: string, source?: HostSource): boolean {
		const normHost = normalizeHostname(host);
		if (!normHost) return false;
		let removed = false;
		if (source) {
			removed = this.#layers[source].delete(normHost);
		} else {
			for (const layer of HOST_SOURCE_PRECEDENCE) {
				if (this.#layers[layer].delete(normHost)) removed = true;
			}
		}
		if (removed) this.#version++;
		return removed;
	}

	replaceSource(
		source: HostSource,
		entries: Iterable<{ host: string; ip: string }> | Record<string, string>,
	): number {
		const target = this.#layers[source];
		target.clear();
		if (
			typeof (entries as Iterable<{ host: string; ip: string }>)[
				Symbol.iterator
			] === 'function'
		) {
			for (const item of entries as Iterable<{ host: string; ip: string }>) {
				const h = normalizeHostname(item.host);
				const ip = item.ip.trim();
				if (h && ip) target.set(h, ip);
			}
		} else {
			const rec = entries as Record<string, string>;
			for (const host in rec) {
				if (!Object.prototype.hasOwnProperty.call(rec, host)) continue;
				const h = normalizeHostname(host);
				const trimmed = rec[host].trim();
				if (h && trimmed) target.set(h, trimmed);
			}
		}
		this.#version++;
		return target.size;
	}

	loadHostsFileText(text: string, source: HostSource = 'os'): number {
		const parsed = parseHostsFile(text);
		return this.replaceSource(source, parsed);
	}

	async syncFromControlClient(client: HolyWispControlClient): Promise<number> {
		const list = await client.listHosts();
		return this.replaceSource('holywisp', list);
	}

	clear(source?: HostSource): void {
		if (source) {
			this.#layers[source].clear();
		} else {
			for (const layer of HOST_SOURCE_PRECEDENCE) {
				this.#layers[layer].clear();
			}
		}
		this.#version++;
	}

	resolve(host: string): string | null {
		const normHost = normalizeHostname(host);
		if (!normHost) return null;
		for (const source of HOST_SOURCE_PRECEDENCE) {
			const ip = this.#layers[source].get(normHost);
			if (ip !== undefined) return ip;
		}
		return null;
	}

	resolveDetailed(host: string): UnifiedHostRecord | null {
		const normHost = normalizeHostname(host);
		if (!normHost) return null;
		for (const source of HOST_SOURCE_PRECEDENCE) {
			const ip = this.#layers[source].get(normHost);
			if (ip !== undefined) {
				return { host: normHost, ip, source };
			}
		}
		return null;
	}

	entries(): UnifiedHostRecord[] {
		const seen = new Map<string, UnifiedHostRecord>();
		for (const source of HOST_SOURCE_PRECEDENCE) {
			for (const [host, ip] of this.#layers[source]) {
				if (!seen.has(host)) {
					seen.set(host, { host, ip, source });
				}
			}
		}
		const sz = seen.size;
		if (sz === 0) return [];
		if (sz === 1) return [seen.values().next().value!];
		const out = new Array<UnifiedHostRecord>(sz);
		let oi = 0;
		let sorted = true;
		for (const rec of seen.values()) {
			if (oi > 0 && out[oi - 1].host.localeCompare(rec.host) > 0) {
				sorted = false;
			}
			out[oi++] = rec;
		}
		if (!sorted) out.sort((a, b) => a.host.localeCompare(b.host));
		return out;
	}

	toRecord(): Record<string, string> {
		const out: Record<string, string> = Object.create(null);
		for (let i = 0; i < HOST_SOURCE_PRECEDENCE.length; i++) {
			const layer = this.#layers[HOST_SOURCE_PRECEDENCE[i]];
			for (const [host, ip] of layer) {
				if (!(host in out)) out[host] = ip;
			}
		}
		return out;
	}
}

function makeAddrInUseError(
	proto: LoopbackProto,
	ip: LoopbackBindIp,
	port: number,
): Error & { code: string } {
	const err = new Error(
		`EADDRINUSE: ${proto} ${ip}:${port} is already bound`,
	) as Error & { code: string };
	err.code = 'EADDRINUSE';
	return err;
}

function ipFamiliesOverlap(a: LoopbackBindIp, b: LoopbackBindIp): boolean {
	if (a === b) return true;
	if (a === '::' || b === '::') return true;
	if (
		(a === '0.0.0.0' && b === '127.0.0.1') ||
		(b === '0.0.0.0' && a === '127.0.0.1')
	) {
		return true;
	}
	return false;
}

/**
 * Lightweight shared loopback listener registry keyed by
 * `(proto, ip, port)` supporting `SO_REUSEADDR` / `SO_EXCLUSIVEADDRUSE`,
 * IPv4 `127.0.0.1` + IPv6 `::1` matching, and HTTP dispatch.
 */
export class LoopbackRouter {
	#bindings: LoopbackBinding[] = [];
	#nextId = 1;

	bind(options: LoopbackBindOptions): LoopbackBinding {
		const { proto, ip, port } = options;
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new RangeError(`Invalid loopback port: ${port}`);
		}
		const reuseAddr = options.reuseAddr === true;
		const exclusiveAddrUse = options.exclusiveAddrUse === true;

		const bindings = this.#bindings;
		for (let i = 0; i < bindings.length; i++) {
			const existing = bindings[i];
			if (existing.proto !== proto || existing.port !== port) continue;
			if (!ipFamiliesOverlap(existing.ip, ip)) continue;
			if (existing.exclusiveAddrUse || exclusiveAddrUse) {
				throw makeAddrInUseError(proto, ip, port);
			}
			if (existing.ip === ip && !(reuseAddr && existing.reuseAddr)) {
				throw makeAddrInUseError(proto, ip, port);
			}
		}

		const binding: LoopbackBinding = {
			id: `lb-${this.#nextId++}`,
			proto,
			ip,
			port,
			reuseAddr,
			exclusiveAddrUse,
			owner: options.owner,
			httpHandler: options.httpHandler,
			onConnect: options.onConnect,
		};
		this.#bindings.push(binding);
		return binding;
	}

	unlisten(
		idOrKey:
			string | { proto: LoopbackProto; ip: LoopbackBindIp; port: number },
	): boolean {
		const before = this.#bindings.length;
		if (typeof idOrKey === 'string') {
			this.#bindings = this.#bindings.filter((b) => b.id !== idOrKey);
		} else {
			this.#bindings = this.#bindings.filter(
				(b) =>
					!(
						b.proto === idOrKey.proto &&
						b.ip === idOrKey.ip &&
						b.port === idOrKey.port
					),
			);
		}
		return this.#bindings.length < before;
	}

	listListeners(): LoopbackListenerInfo[] {
		const bindings = this.#bindings;
		const out = new Array<LoopbackListenerInfo>(bindings.length);
		for (let i = 0; i < bindings.length; i++) {
			const b = bindings[i];
			const info: LoopbackListenerInfo = {
				id: b.id,
				proto: b.proto,
				ip: b.ip,
				port: b.port,
				reuseAddr: b.reuseAddr,
				exclusiveAddrUse: b.exclusiveAddrUse,
			};
			if (b.owner !== undefined) info.owner = b.owner;
			out[i] = info;
		}
		return out;
	}

	match(
		proto: LoopbackProto,
		targetIp: string,
		port: number,
	): LoopbackBinding | null {
		const norm = normalizeHostname(targetIp);
		const bindings = this.#bindings;
		if (bindings.length === 0) return null;

		const findLatest = (ip: LoopbackBindIp): LoopbackBinding | null => {
			for (let i = bindings.length - 1; i >= 0; i--) {
				const b = bindings[i];
				if (b.proto === proto && b.port === port && b.ip === ip) return b;
			}
			return null;
		};

		if (norm === 'localhost' || norm.endsWith('.localhost')) {
			return (
				findLatest('127.0.0.1') ??
				findLatest('::1') ??
				findLatest('0.0.0.0') ??
				findLatest('::')
			);
		}
		if (norm === '::1' || norm === '0:0:0:0:0:0:0:1') {
			return findLatest('::1') ?? findLatest('::');
		}
		if (
			isIpv4Loopback(norm) ||
			(norm.startsWith('::ffff:') &&
				isIpv4Loopback(norm.slice('::ffff:'.length)))
		) {
			return (
				findLatest('127.0.0.1') ?? findLatest('0.0.0.0') ?? findLatest('::')
			);
		}
		return null;
	}

	async dispatchHttp(
		req: LoopbackHttpRequest,
		hostsTable?: UnifiedHostsTable,
	): Promise<Response | null> {
		const rawUrl = req.url;
		if (!rawUrl || rawUrl.indexOf(':') === -1) return null;
		let parsed: URL;
		try {
			parsed = new URL(rawUrl);
		} catch {
			return null;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		const port = parsed.port
			? Number(parsed.port)
			: parsed.protocol === 'https:'
				? 443
				: 80;
		const hostname = normalizeHostname(parsed.hostname);
		const resolvedIp = hostsTable?.resolve(hostname) ?? hostname;
		if (!isLoopbackHost(resolvedIp)) {
			return null;
		}

		const binding =
			this.match('http', resolvedIp, port) ??
			this.match('tcp', resolvedIp, port);
		if (!binding || !binding.httpHandler) {
			return null;
		}

		// Always preserve the original Host header.
		const headers: Record<string, string> = { ...req.headers };
		let hasHost = false;
		for (const k in headers) {
			if (
				k.length === 4 &&
				(k === 'host' ||
					k === 'Host' ||
					((k.charCodeAt(0) | 32) === 104 &&
						(k.charCodeAt(1) | 32) === 111 &&
						(k.charCodeAt(2) | 32) === 115 &&
						(k.charCodeAt(3) | 32) === 116))
			) {
				hasHost = true;
				break;
			}
		}
		if (!hasHost) {
			headers.Host = parsed.host;
		}

		return await binding.httpHandler({
			url: req.url,
			method: req.method,
			headers,
			body: req.body,
		});
	}
}
