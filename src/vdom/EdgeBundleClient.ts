/**
 * Browser-side STomp Page Bundle v1 client (`EdgeBundleClient`).
 *
 * Re-exports the shared wire codec from `../edgeBundleWire` and provides HTTP/3
 * POST (`/_pb`, `/stomp/pb`) and Wisp `0x05`/`0xE7` streaming with automatic
 * negative backoff when the edge endpoint is unavailable.
 */

import {
	applyCompressionFlags,
	buildBrowserIdentityHeaders,
	ClientCacheManifest,
	decodePageBundleStream,
	encodePageBundleRequest,
	PB_DEFAULT_ENDPOINT,
	PB_DEFAULT_FLAGS,
	PB_ENTRY_TYPE,
	PB_FLAG,
	PB_WISP_EXT_TYPE,
	PB_WISP_STREAM_TYPE,
	type PageBundleDecodeResult,
	type PageBundleEntry,
	type PageBundleRequestInput,
} from '../edgeBundleWire';

export {
	applyCompressionFlags,
	buildBrowserIdentityHeaders,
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
	encodeDomSnapshotPayload,
	encodePageBundleFrame,
	encodePageBundleRequest,
	encodeStateHydratePayload,
	encodeTrailerPayload,
	encodeWasmHeapPayload,
	encodeWsHandoffPayload,
	ENTRY_DOM_SNAPSHOT,
	ENTRY_READY_STATE,
	ENTRY_STATE_HYDRATE,
	ENTRY_WASM_HEAP,
	ENTRY_WS_HANDOFF,
	fnv1a64UrlHash,
	inflatePageBundleEntry,
	normalizeWsHandoffUrl,
	PageBundleStreamDecoder,
	pbBrotliSupported,
	pbGzipSupported,
	pbNativeBrotliSupported,
	PB_ALT_ENDPOINT,
	PB_DEFAULT_ENDPOINT,
	PB_DEFAULT_FLAGS,
	PB_ENCODING_BROTLI,
	PB_ENCODING_GZIP,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	PB_FLAG,
	PB_KEY_LEN,
	PB_MAX_REQ_BYTES,
	PB_RESP_XOR_MASK,
	PB_WIRE_VERSION,
	PB_WISP_EXT_TYPE,
	PB_WISP_STREAM_TYPE,
	xorMaskInPlace,
	type CachedManifestRecord,
	type DecodedPageBundleRequest,
	type DomSnapshotPayload,
	type EncodedPageBundleRequest,
	type PageBundleDecodeResult,
	type PageBundleEntry,
	type PageBundleEntryType,
	type PageBundleRequestInput,
	type PageBundleTrailerStats,
	type SerializedPendingTimer,
	type SsrExecutionStats,
	type StateHydratePayload,
	type WasmHeapWireListener,
	type WasmHeapWirePayload,
	type WsHandoffFrame,
	type WsHandoffPayload,
	type BrowserIdentityInput,
} from '../edgeBundleWire';

const U64_MASK = 0xffffffffffffffffn;
const DEFAULT_BACKOFF_MS = 60_000;
const TRANSIENT_BACKOFF_STEPS_MS = [2_000, 5_000, 15_000, 60_000];
const EARLY_PB_MAX_AGE_MS = 15_000;

interface EarlyPbHandoff {
	url: string;
	endpoint: string;
	responseKey: Uint8Array;
	promise: Promise<Response>;
	startedAt: number;
}

export interface PreloadedResourceCacheLike {
	set(
		url: string,
		entry: {
			status: number;
			url: string;
			contentType: string;
			headers: Array<[string, string]>;
			body: Uint8Array;
			entryType: number;
		},
	): void;
}

export interface WispPageBundleStreamOptions {
	streamType: number;
	extType: number;
	signal?: AbortSignal;
}

export interface WispPageBundleTransport {
	openPageBundleStream(
		requestBytes: Uint8Array,
		options: WispPageBundleStreamOptions,
	):
		| Promise<
				ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array
		  >
		| ReadableStream<Uint8Array>
		| AsyncIterable<Uint8Array>
		| Uint8Array;
}

export interface EdgeBundleClientOptions {
	/** HTTP/3 POST endpoint (defaults to `/_pb`; `/stomp/pb` is also supported). */
	endpoint?: string;
	fetchImpl?: typeof fetch;
	wispTransport?: WispPageBundleTransport;
	cacheManifest?: ClientCacheManifest;
	defaultFlags?: number;
	/**
	 * Ask the edge for Brotli-packed entries (sets `PB_FLAG.BROTLI`). On by
	 * default when native `DecompressionStream('brotli')` or `brotliDec.wasm`
	 * is available; set `false` to opt out.
	 */
	brotli?: boolean;
	/**
	 * Ask the edge for Gzip-packed entries as fallback when Brotli is unavailable
	 * (`PB_FLAG.GZIP`). On by default when `DecompressionStream('gzip')` exists;
	 * set `false` to opt out.
	 */
	gzip?: boolean;
	/**
	 * Ask the edge for verified ready-state snapshots (`PB_FLAG.SSR`). Off by
	 * default so experimental server-side state resuming is opt-in and separate
	 * from fast network asset bundling (`PB_DEFAULT_FLAGS`); set `true` to opt in.
	 */
	readyState?: boolean;
	preloadedCache?: PreloadedResourceCacheLike;
	/** Optional callback fired for decoded 200 JS/CSS entries so the host can persist them. */
	onSubresourceCached?: (
		url: string,
		status: number,
		contentType: string,
		headers: Array<[string, string]>,
		body: Uint8Array,
	) => void;
	/** Optional promise awaited (up to 150 ms) before sending cacheManifest hashes. */
	readyPromise?: Promise<unknown>;
	/** Negative backoff duration (ms) after 404/503/network error (default 60000; 0 disables). */
	backoffMs?: number;
}

/**
 * Browser-side STomp 1-RTT Page Bundle client supporting both obscured HTTP/3 POST
 * (`/_pb`, `/stomp/pb`) and Wisp `0x05`/`0xE7` stream transports.
 */
export class EdgeBundleClient {
	readonly endpoint: string;
	readonly cacheManifest: ClientCacheManifest;
	private readonly fetchImpl: typeof fetch;
	private readonly wispTransport?: WispPageBundleTransport;
	private readonly defaultFlags: number;
	private readonly brotli: boolean;
	private readonly gzip: boolean;
	private readyState: boolean;
	private readonly preloadedCache?: PreloadedResourceCacheLike;
	private readonly onSubresourceCached?: EdgeBundleClientOptions['onSubresourceCached'];
	private readyPromise: Promise<unknown> | null;
	private readonly backoffMs: number;
	private backoffUntil = 0;
	private consecutiveFailures = 0;

	constructor(options: EdgeBundleClientOptions | null = {}) {
		const opts = options ?? {};
		this.endpoint = opts.endpoint ?? PB_DEFAULT_ENDPOINT;
		this.cacheManifest = opts.cacheManifest ?? new ClientCacheManifest(2048);
		this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
		this.wispTransport = opts.wispTransport;
		this.defaultFlags = opts.defaultFlags ?? PB_DEFAULT_FLAGS;
		this.brotli = opts.brotli !== false;
		this.gzip = opts.gzip !== false;
		this.readyState = opts.readyState === true;
		this.preloadedCache = opts.preloadedCache;
		this.onSubresourceCached = opts.onSubresourceCached;
		this.readyPromise = opts.readyPromise ?? null;
		this.backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
	}

	/** Enable or disable experimental ready-state resuming (`PB_FLAG.SSR`). */
	setReadyState(enabled: boolean): void {
		this.readyState = Boolean(enabled);
	}

	/** Whether experimental ready-state resuming (`PB_FLAG.SSR`) is enabled. */
	isReadyStateEnabled(): boolean {
		return this.readyState;
	}

	private withCompressionFlags(flags: number): number {
		return applyCompressionFlags(flags, this.brotli, this.gzip);
	}

	private resolveRequestFlags(explicitFlags?: number): number {
		const base =
			explicitFlags ??
			(this.readyState ? this.defaultFlags | PB_FLAG.SSR : this.defaultFlags);
		return this.withCompressionFlags(base);
	}

	/** Whether HTTP `/_pb` is currently in negative backoff after a 404/503/network error. */
	isBackedOff(now = Date.now()): boolean {
		return this.backoffMs > 0 && now < this.backoffUntil;
	}

	resetBackoff(): void {
		this.backoffUntil = 0;
		this.consecutiveFailures = 0;
	}

	private recordTransientBackoff(): void {
		if (this.backoffMs <= 0) return;
		const step =
			TRANSIENT_BACKOFF_STEPS_MS[
				Math.min(
					this.consecutiveFailures,
					TRANSIENT_BACKOFF_STEPS_MS.length - 1,
				)
			];
		this.consecutiveFailures += 1;
		this.backoffUntil = Date.now() + Math.min(step, this.backoffMs);
	}

	async fetchBundle(
		request: PageBundleRequestInput,
		onEntry?: (entry: PageBundleEntry) => void | Promise<void>,
	): Promise<PageBundleDecodeResult> {
		const useWisp =
			request.transport === 'wisp' ||
			(request.transport === undefined && this.wispTransport !== undefined);
		const endpoint = request.endpoint ?? this.endpoint;

		if (!useWisp && this.isBackedOff()) {
			throw new Error(`Edge bundle endpoint ${endpoint} in negative backoff`);
		}

		if (this.readyPromise) {
			const pending = this.readyPromise;
			this.readyPromise = null;
			let readyTimer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				pending.catch(() => {
					/* ignore hydration errors */
				}),
				new Promise<void>((resolve) => {
					readyTimer = setTimeout(resolve, 150);
				}),
			]).finally(() => {
				if (readyTimer !== undefined) clearTimeout(readyTimer);
			});
		}

		let mergedHashes: bigint[];
		if (request.cacheHashes && request.cacheHashes.length > 0) {
			mergedHashes = [];
			const seen = new Set<bigint>();
			for (const h of request.cacheHashes) {
				const masked = h & U64_MASK;
				if (!seen.has(masked)) {
					seen.add(masked);
					mergedHashes.push(masked);
				}
			}
			if (!request.bypassCacheManifest) {
				for (const h of this.cacheManifest.getHashes()) {
					if (mergedHashes.length >= 4096) break;
					if (!seen.has(h)) {
						seen.add(h);
						mergedHashes.push(h);
					}
				}
			}
		} else if (!request.bypassCacheManifest) {
			const cached = this.cacheManifest.getHashes();
			mergedHashes = cached.length > 4096 ? cached.slice(0, 4096) : cached;
		} else {
			mergedHashes = [];
		}

		let mergedHeaders: Array<[string, string]>;
		const haveHeader = new Set<string>();
		if (Array.isArray(request.headers)) {
			const reqHeaders = request.headers;
			mergedHeaders = new Array(reqHeaders.length);
			for (let i = 0; i < reqHeaders.length; i++) {
				const k = reqHeaders[i][0];
				const v = reqHeaders[i][1];
				mergedHeaders[i] = [k, v];
				haveHeader.add(k.toLowerCase());
			}
		} else if (request.headers) {
			mergedHeaders = Object.entries(request.headers);
			for (let i = 0; i < mergedHeaders.length; i++) {
				haveHeader.add(mergedHeaders[i][0].toLowerCase());
			}
		} else {
			mergedHeaders = [];
		}
		for (const [hk, hv] of buildBrowserIdentityHeaders()) {
			const lower = hk.toLowerCase();
			if (!haveHeader.has(lower)) {
				let value = hv;
				if (lower === 'user-agent') {
					let idx = value.indexOf('HeadlessChrome/');
					if (idx !== -1) {
						let buf = '';
						let last = 0;
						while (idx !== -1) {
							const prev = idx === 0 ? -1 : value.charCodeAt(idx - 1);
							const isWord =
								(prev >= 65 && prev <= 90) ||
								(prev >= 97 && prev <= 122) ||
								(prev >= 48 && prev <= 57) ||
								prev === 95;
							if (!isWord) {
								buf += value.slice(last, idx) + 'Chrome/';
								last = idx + 15;
								idx = value.indexOf('HeadlessChrome/', last);
							} else {
								idx = value.indexOf('HeadlessChrome/', idx + 1);
							}
						}
						if (last !== 0) value = buf + value.slice(last);
					}
				} else if (lower === 'sec-ch-ua') {
					let idx = value.indexOf('"HeadlessChrome"');
					if (idx !== -1) {
						let buf = '';
						let last = 0;
						while (idx !== -1) {
							buf += value.slice(last, idx) + '"Google Chrome"';
							last = idx + 16;
							idx = value.indexOf('"HeadlessChrome"', last);
						}
						value = buf + value.slice(last);
					}
				}
				mergedHeaders.push([hk, value]);
				haveHeader.add(lower);
			}
		}

		let streamSource:
			| ReadableStream<Uint8Array>
			| AsyncIterable<Uint8Array>
			| Uint8Array
			| undefined;
		let responseKey: Uint8Array | undefined;

		const early = (globalThis as { __earlyPb?: EarlyPbHandoff }).__earlyPb;
		if (early) {
			delete (globalThis as { __earlyPb?: EarlyPbHandoff }).__earlyPb;
			if (
				!useWisp &&
				(request.method ?? 'GET') === 'GET' &&
				!request.body &&
				!haveHeader.has('cookie') &&
				early.url === request.url &&
				early.endpoint === endpoint &&
				Date.now() - early.startedAt < EARLY_PB_MAX_AGE_MS
			) {
				try {
					const res = await early.promise;
					if (res.ok) {
						this.backoffUntil = 0;
						this.consecutiveFailures = 0;
						streamSource = res.body
							? res.body
							: new Uint8Array(await res.arrayBuffer());
						responseKey = early.responseKey;
					} else {
						res?.body?.cancel().catch(() => {
							/* ignore */
						});
					}
				} catch {
					/* ignore */
				}
			} else {
				early.promise.then(
					(r) =>
						r?.body?.cancel().catch(() => {
							/* ignore */
						}),
					() => {
						/* ignore */
					},
				);
			}
		}

		if (!streamSource || !responseKey) {
			const encoded = encodePageBundleRequest({
				...request,
				headers: mergedHeaders,
				flags: this.resolveRequestFlags(request.flags),
				cacheHashes: mergedHashes,
			});
			responseKey = encoded.responseKey;

			if (useWisp) {
				if (!this.wispTransport) {
					throw new Error('Wisp transport requested but not configured');
				}
				streamSource = await this.wispTransport.openPageBundleStream(
					encoded.bytes,
					{
						streamType: PB_WISP_STREAM_TYPE,
						extType: PB_WISP_EXT_TYPE,
						signal: request.signal,
					},
				);
			} else {
				let response: Response;
				try {
					response = await this.fetchImpl(endpoint, {
						method: 'POST',
						headers: {
							'Content-Type': 'application/octet-stream',
						},
						body: encoded.bytes as unknown as BodyInit,
						signal: request.signal,
					});
				} catch (err) {
					if (this.backoffMs > 0 && !request.signal?.aborted) {
						this.recordTransientBackoff();
					}
					throw err;
				}
				if (!response.ok) {
					await response.body?.cancel().catch(() => {
						/* ignore */
					});
					// Only enter global negative backoff when the /_pb endpoint itself is
					// unavailable (404/405/501/503). Transient 503 steps 2s -> 5s -> 15s -> 60s.
					if (this.backoffMs > 0) {
						if (
							response.status === 404 ||
							response.status === 405 ||
							response.status === 501
						) {
							this.backoffUntil = Date.now() + this.backoffMs;
						} else if (response.status === 503) {
							this.recordTransientBackoff();
						}
					}
					throw new Error(
						`Edge bundle HTTP ${response.status} from ${endpoint}`,
					);
				}
				this.backoffUntil = 0;
				this.consecutiveFailures = 0;
				if (response.body) {
					streamSource = response.body;
				} else {
					streamSource = new Uint8Array(await response.arrayBuffer());
				}
			}
		}

		return decodePageBundleStream(
			streamSource,
			responseKey,
			async (entry) => {
				if (entry.entryType === PB_ENTRY_TYPE.CACHE_HIT_ACK) {
					this.cacheManifest.touch(entry.urlHash);
				} else if (
					entry.entryType === PB_ENTRY_TYPE.CSS ||
					entry.entryType === PB_ENTRY_TYPE.JS ||
					entry.entryType === PB_ENTRY_TYPE.FONT ||
					entry.entryType === PB_ENTRY_TYPE.ICON
				) {
					if (entry.status >= 200 && entry.status < 400) {
						this.cacheManifest.addHash(entry.urlHash, {
							url: entry.finalUrl,
							entryType: entry.entryType,
							contentType: entry.contentType,
						});
						if (this.preloadedCache && entry.finalUrl) {
							this.preloadedCache.set(entry.finalUrl, {
								status: entry.status,
								url: entry.finalUrl,
								contentType: entry.contentType,
								headers: entry.headers,
								body: entry.payload,
								entryType: entry.entryType,
							});
						}
						if (
							this.onSubresourceCached &&
							entry.status === 200 &&
							(entry.entryType === PB_ENTRY_TYPE.JS ||
								entry.entryType === PB_ENTRY_TYPE.CSS) &&
							entry.finalUrl &&
							entry.payload.byteLength > 0 &&
							entry.payload.byteLength <= 4 * 1024 * 1024
						) {
							try {
								this.onSubresourceCached(
									entry.finalUrl,
									entry.status,
									entry.contentType,
									entry.headers,
									entry.payload,
								);
							} catch {
								// ignore persistence callback failures
							}
						}
					}
				}
				if (onEntry) {
					await onEntry(entry);
				}
			},
			onEntry ? { retainEntries: false } : undefined,
		);
	}
}
