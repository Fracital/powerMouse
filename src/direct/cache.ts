// In-memory LRU cache + in-flight request coalescing for direct frames.
// Multiple slots loading shared libraries (gpt.js, pubads_impl.js, prebid.js,
// creative images) coalesce onto one network fetch and one WASM rewrite.

export interface CachedResponse {
	url: string;
	status: number;
	statusText: string;
	contentType: string;
	headers: Record<string, string>;
	bytes: Uint8Array;
	/** Lazily populated rewritten JS text (for script responses) */
	rewrittenJs?: string;
	/** Lazily created object URL for rewritten JS (enables V8 bytecode caching) */
	scriptBlobUrl?: string;
	/** Lazily populated rewritten CSS text (for stylesheet responses) */
	rewrittenCss?: string;
	/** Lazily created object URL (for images/fonts/blobs) */
	blobUrl?: string;
	size: number;
	expiresAt: number;
}

export interface DirectCacheStats {
	hits: number;
	misses: number;
	coalesced: number;
	jsRewrites: number;
	jsCacheHits: number;
	bytesCached: number;
	entries: number;
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_AGE_RE = /(?:^|[\s,])max-age\s*=\s*(?:"(-?\d+)"|(-?\d+))/;

function revokeSafe(url: string | undefined): void {
	if (!url || typeof URL === 'undefined' || !URL.revokeObjectURL) return;
	try {
		URL.revokeObjectURL(url);
	} catch {
		// ignore
	}
}

export class DirectCache {
	private entries = new Map<string, CachedResponse>();
	private inflight = new Map<string, Promise<CachedResponse>>();
	private totalBytes = 0;
	private generation = 0;
	private maxBytes: number;
	private defaultTtlMs: number;
	private statsData: DirectCacheStats = {
		hits: 0,
		misses: 0,
		coalesced: 0,
		jsRewrites: 0,
		jsCacheHits: 0,
		bytesCached: 0,
		entries: 0,
	};

	constructor(maxBytes = DEFAULT_MAX_BYTES, defaultTtlMs = DEFAULT_TTL_MS) {
		this.maxBytes = maxBytes;
		this.defaultTtlMs = defaultTtlMs;
	}

	get(url: string): CachedResponse | undefined {
		const hit = this.entries.get(url);
		if (!hit) return undefined;
		if (hit.expiresAt <= Date.now()) {
			this.delete(url);
			return undefined;
		}
		// Refresh LRU position
		this.entries.delete(url);
		this.entries.set(url, hit);
		this.statsData.hits++;
		return hit;
	}

	private evictToBudget(reserve = 0): void {
		if (this.totalBytes + reserve <= this.maxBytes || !this.entries.size) {
			return;
		}
		for (const [oldest, entry] of this.entries) {
			revokeSafe(entry.blobUrl);
			revokeSafe(entry.scriptBlobUrl);
			this.totalBytes -= entry.size;
			this.entries.delete(oldest);
			if (this.totalBytes + reserve <= this.maxBytes) break;
		}
		this.statsData.bytesCached = this.totalBytes;
		this.statsData.entries = this.entries.size;
	}

	set(url: string, entry: CachedResponse, maxAgeMs?: number): void {
		if (!Number.isFinite(entry.size) || entry.size < 0) return;
		if (entry.size > this.maxBytes / 2) return;
		if (this.entries.has(url)) this.delete(url);
		const ttl = maxAgeMs ?? this.defaultTtlMs;
		if (!Number.isFinite(ttl) || ttl <= 0) return;
		entry.expiresAt = Date.now() + ttl;
		this.evictToBudget(entry.size);
		this.entries.set(url, entry);
		this.totalBytes += entry.size;
		this.statsData.bytesCached = this.totalBytes;
		this.statsData.entries = this.entries.size;
	}

	/**
	 * Accounts for lazily derived strings (`rewrittenJs`, `rewrittenCss`) added
	 * to an existing cached entry so LRU eviction enforces `maxBytes` accurately.
	 */
	addBytes(url: string, delta: number): void {
		if (!Number.isFinite(delta) || delta <= 0) return;
		const entry = this.entries.get(url);
		if (!entry) return;
		entry.size += delta;
		this.totalBytes += delta;
		this.evictToBudget(0);
		this.statsData.bytesCached = this.totalBytes;
		this.statsData.entries = this.entries.size;
	}

	/**
	 * Coalesces concurrent GET requests for the same URL onto a single upstream
	 * fetch so multiple slots requesting `gpt.js` at the same millisecond make
	 * exactly 1 network request.
	 */
	async getOrFetch(
		url: string,
		fetcher: () => Promise<{
			entry: CachedResponse;
			cacheable: boolean;
			maxAgeMs?: number;
		}>,
	): Promise<CachedResponse> {
		const cached = this.get(url);
		if (cached) return cached;

		const pending = this.inflight.get(url);
		if (pending) {
			this.statsData.coalesced++;
			return pending;
		}

		this.statsData.misses++;
		const gen = this.generation;
		const promise = fetcher()
			.then(({ entry, cacheable, maxAgeMs }) => {
				if (cacheable && this.generation === gen) {
					this.set(url, entry, maxAgeMs);
				}
				return entry;
			})
			.finally(() => {
				if (this.inflight.get(url) === promise) {
					this.inflight.delete(url);
				}
			});
		this.inflight.set(url, promise);
		return promise;
	}

	recordJsRewrite(hit: boolean): void {
		if (hit) this.statsData.jsCacheHits++;
		else this.statsData.jsRewrites++;
	}

	stats(): DirectCacheStats {
		return {
			...this.statsData,
			bytesCached: this.totalBytes,
			entries: this.entries.size,
		};
	}

	delete(url: string): void {
		const old = this.entries.get(url);
		if (!old) return;
		revokeSafe(old.blobUrl);
		revokeSafe(old.scriptBlobUrl);
		this.totalBytes -= old.size;
		this.entries.delete(url);
		this.statsData.bytesCached = this.totalBytes;
		this.statsData.entries = this.entries.size;
	}

	clear(): void {
		this.generation++;
		for (const entry of this.entries.values()) {
			revokeSafe(entry.blobUrl);
			revokeSafe(entry.scriptBlobUrl);
		}
		this.entries.clear();
		this.inflight.clear();
		this.totalBytes = 0;
		this.statsData.bytesCached = 0;
		this.statsData.entries = 0;
	}
}

/** Parse Cache-Control max-age (in ms) or reject no-store / no-cache / max-age=0 */
export function parseCacheControl(header: string | undefined): {
	cacheable: boolean;
	maxAgeMs?: number;
} {
	if (!header) return { cacheable: true };
	switch (header) {
		case 'no-store':
		case 'no-cache':
		case 'no-store, no-cache':
		case 'no-cache, no-store':
		case 'private, no-cache':
		case 'private, no-store':
		case 'no-cache, no-store, must-revalidate':
		case 'max-age=0':
		case 'private, max-age=0':
		case 'public, max-age=0':
		case 'no-cache, max-age=0':
		case 'max-age=0, must-revalidate':
			return { cacheable: false };
		case 'public':
		case 'private':
		case 'immutable':
		case 'must-revalidate':
			return { cacheable: true };
	}
	const lower = header.toLowerCase();
	if (lower.includes('no-store') || lower.includes('no-cache')) {
		return { cacheable: false };
	}
	if (!lower.includes('max-age')) return { cacheable: true };
	const len = lower.length;
	for (
		let idx = lower.indexOf('max-age');
		idx !== -1;
		idx = lower.indexOf('max-age', idx + 7)
	) {
		if (idx > 0) {
			const prev = lower.charCodeAt(idx - 1);
			if (prev !== 44 && prev > 32) {
				if (prev === 160 || prev >= 0x1680) {
					const m = MAX_AGE_RE.exec(lower);
					if (m) {
						const secs = Number(m[1] ?? m[2]);
						if (secs <= 0) return { cacheable: false };
						return {
							cacheable: true,
							maxAgeMs: Math.min(secs * 1000, 30 * 60 * 1000),
						};
					}
					return { cacheable: true };
				}
				continue;
			}
		}
		let p = idx + 7;
		let c: number;
		while (
			p < len &&
			((c = lower.charCodeAt(p)) === 32 ||
				c === 9 ||
				c === 10 ||
				c === 12 ||
				c === 13)
		)
			p++;
		if (p >= len || lower.charCodeAt(p) !== 61) continue;
		p++;
		while (
			p < len &&
			((c = lower.charCodeAt(p)) === 32 ||
				c === 9 ||
				c === 10 ||
				c === 12 ||
				c === 13)
		)
			p++;
		if (p >= len) return { cacheable: true };
		const quoted = lower.charCodeAt(p) === 34;
		if (quoted) p++;
		let neg = false;
		if (p < len && lower.charCodeAt(p) === 45) {
			neg = true;
			p++;
		}
		const numStart = p;
		let val = 0;
		while (p < len) {
			const d = lower.charCodeAt(p) - 48;
			if (d < 0 || d > 9) break;
			val = val * 10 + d;
			p++;
		}
		if (p === numStart) continue;
		if (quoted && (p >= len || lower.charCodeAt(p) !== 34)) continue;
		const secs = neg ? -val : val;
		if (secs <= 0) return { cacheable: false };
		return { cacheable: true, maxAgeMs: Math.min(secs * 1000, 30 * 60 * 1000) };
	}
	return { cacheable: true };
}
