export interface NativePoolStats {
	threads: number;
	active: number;
	queued: number;
	completed: number;
	failed: number;
	rssKb: number;
	uptimeMs: number;
}

export interface NativeFetchInit {
	method?: string;
	headers?: Record<string, string>;
	body?: Uint8Array | string;
	timeoutMs?: number;
}

export interface NativeFetchRequest extends NativeFetchInit {
	url: string;
}

export interface NativeFetchWireRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	bodyBase64?: string;
	timeoutMs?: number;
}

export interface NativeFetchResult {
	ok: boolean;
	status: number;
	finalUrl: string;
	contentType: string;
	headers: Record<string, string>;
	bodyBase64: string;
	elapsedMs: number;
	workerTid: number;
	error: string | null;
}

export interface StompNativeBridge {
	readonly version: string;
	stats(): Promise<NativePoolStats>;
	runtime(): Promise<Record<string, unknown> | null>;
	fetch(request: NativeFetchWireRequest): Promise<NativeFetchResult>;
	batchFetch(requests: NativeFetchWireRequest[]): Promise<NativeFetchResult[]>;
}

interface GlobalWithNativeBridge {
	__stompNative?: StompNativeBridge;
}

function getBridge(): StompNativeBridge | null {
	if (typeof globalThis === 'undefined') return null;
	const bridge = (globalThis as unknown as GlobalWithNativeBridge)
		.__stompNative;
	if (!bridge || typeof bridge !== 'object') return null;
	if (
		typeof bridge.stats !== 'function' ||
		typeof bridge.runtime !== 'function' ||
		typeof bridge.fetch !== 'function' ||
		typeof bridge.batchFetch !== 'function'
	) {
		return null;
	}
	return bridge;
}

const UTF8_ENCODER = new TextEncoder();

function encodeBase64(input: Uint8Array | string): string {
	if (input === '') return '';
	const bytes = typeof input === 'string' ? UTF8_ENCODER.encode(input) : input;
	const len = bytes.byteLength;
	if (len === 0) return '';
	const chunk = 0x4000;
	if (len <= chunk) {
		return btoa(String.fromCharCode.apply(null, bytes as unknown as number[]));
	}
	let binary = '';
	for (let i = 0; i < len; i += chunk) {
		const slice = bytes.subarray(i, Math.min(i + chunk, len));
		binary += String.fromCharCode.apply(null, slice as unknown as number[]);
	}
	return btoa(binary);
}

export function decodeNativeBody(base64: string): Uint8Array {
	if (!base64) return new Uint8Array(0);
	const binary = atob(base64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

function toWireRequest(
	url: string,
	init?: NativeFetchInit,
): NativeFetchWireRequest {
	const req: NativeFetchWireRequest = { url };
	if (!init) return req;
	if (init.method !== undefined) req.method = init.method;
	if (init.headers !== undefined) req.headers = init.headers;
	if (init.body !== undefined) req.bodyBase64 = encodeBase64(init.body);
	if (init.timeoutMs !== undefined) req.timeoutMs = init.timeoutMs;
	return req;
}

function finiteNumber(v: unknown): number {
	if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
	if (typeof v === 'string' && v !== '') {
		const n = Number(v);
		return Number.isFinite(n) ? n : 0;
	}
	return 0;
}

function normalizeStats(raw: unknown): NativePoolStats | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	return {
		threads: finiteNumber(r.threads),
		active: finiteNumber(r.active),
		queued: finiteNumber(r.queued),
		completed: finiteNumber(r.completed),
		failed: finiteNumber(r.failed),
		rssKb: finiteNumber(r.rssKb ?? r.rss_kb),
		uptimeMs: finiteNumber(r.uptimeMs ?? r.uptime_ms),
	};
}

export function hasNativeBridge(): boolean {
	return getBridge() !== null;
}

export async function getNativeStats(): Promise<NativePoolStats | null> {
	const bridge = getBridge();
	if (!bridge) return null;
	const raw = await bridge.stats();
	return normalizeStats(raw);
}

export async function getNativeHolyWispRuntime(): Promise<Record<
	string,
	unknown
> | null> {
	const bridge = getBridge();
	if (!bridge) return null;
	const raw = await bridge.runtime();
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	return raw;
}

export async function nativeFetch(
	url: string,
	init?: NativeFetchInit,
): Promise<NativeFetchResult | null> {
	const bridge = getBridge();
	if (!bridge) return null;
	return bridge.fetch(toWireRequest(url, init));
}

export async function nativeBatchFetch(
	requests: NativeFetchRequest[],
): Promise<NativeFetchResult[] | null> {
	const bridge = getBridge();
	if (!bridge) return null;
	const len = requests.length;
	const wire = new Array<NativeFetchWireRequest>(len);
	for (let i = 0; i < len; i++) {
		const req = requests[i];
		wire[i] = toWireRequest(req.url, req);
	}
	return bridge.batchFetch(wire);
}
