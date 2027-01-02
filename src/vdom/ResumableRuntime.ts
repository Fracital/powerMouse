/**
 * Server-Side JS Execution + DOM Snapshot & Resumable Client Handoff
 * (`src/vdom/ResumableRuntime.ts`).
 *
 * Runs initial page HTML + JS inside a bounded, in-process `VdomWorkerRuntime`
 * on the server (with exact requester viewport/DPR, AST scope-lifting, and V8
 * CPU/time budget enforcement), suspends the full cyclic JS heap + closures +
 * DOM node refs + event listeners + pending timers right after
 * `DOMContentLoaded`, and packs `ENTRY_DOM_SNAPSHOT` (9) + `ENTRY_STATE_HYDRATE`
 * (10) frames for 1-RTT Page Bundle v1 delivery.
 */

import {
	encodeDomSnapshotPayload,
	encodeStateHydratePayload,
	fnv1a64UrlHash,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	type DomSnapshotPayload,
	type PageBundleEntry,
	type SerializedPendingTimer,
	type StateHydratePayload,
} from '../edgeBundleWire';
import {
	stampSsrNodeIds,
	suspendHeap,
	type ResumeHeapResult,
	type SerializedHeapSnapshot,
	type TrackedTimerRecord,
} from './HeapSuspend';
import {
	computeSsrScriptKey,
	VdomWorkerRuntime,
	type VdomResourceLoader,
} from './vdomWorker';
import { serializeChildren, serializeNode } from './VirtualDOM';
import {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	WIRE_OP,
} from './WireProtocol';

export const DEFAULT_SSR_BUDGET_MS = 250;
export const DEFAULT_SSR_MAX_HTML_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SUBRESOURCE_MAX_WORKERS = 16;

export interface SsrViewportConfig {
	width: number;
	height: number;
	dpr: number;
	screenWidth?: number;
	screenHeight?: number;
	colorScheme?: 'dark' | 'light';
	reducedMotion?: 'no-preference' | 'reduce';
	forcedColors?: 'none' | 'active';
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	invertedColors?: 'none' | 'inverted';
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
	hover?: 'hover' | 'none';
	anyHover?: 'hover' | 'none';
	pointer?: 'fine' | 'coarse' | 'none';
	anyPointer?: 'fine' | 'coarse' | 'none';
}

export interface SsrHostEnvConfig {
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	hardwareConcurrency?: number;
	deviceMemory?: number;
	maxTouchPoints?: number;
	userAgentData?: unknown;
	timeZone?: string;
}

export const DEFAULT_SSR_VIEWPORT: SsrViewportConfig = {
	width: 1280,
	height: 720,
	dpr: 1,
};

export interface ServerSubresourceRecord {
	body: string | Uint8Array;
	contentType?: string;
	status?: number;
	headers?: Array<[string, string]>;
}

export interface ServerRenderOptions {
	url: string;
	html: string;
	subresources?:
		| Map<string, ServerSubresourceRecord>
		| Record<string, string | ServerSubresourceRecord>;
	initialCookies?: string;
	/** Strict CPU/wall-clock execution budget in ms (default 250ms). */
	ssrBudgetMs?: number;
	/** Maximum serialized snapshot HTML size in bytes (default 4 MiB). */
	maxHtmlBytes?: number;
	/** Requester viewport dimensions + DPR propagated to window/screen/matchMedia/IntersectionObserver. */
	viewport?: Partial<SsrViewportConfig>;
	/** Optional host identity/locale environment forwarded into SSR INIT. */
	hostEnv?: SsrHostEnvConfig;
	/** Enable AST scope-lifting + 2-pass cyclic heap suspension (default true). */
	enableHeapSuspend?: boolean;
	/** Optional fallback loader for subresources not pre-bundled in `subresources`. */
	fetchResource?: VdomResourceLoader;
}

export interface ServerRenderResult {
	snapshot: DomSnapshotPayload;
	state: StateHydratePayload;
	snapshotEntry: PageBundleEntry;
	stateEntry: PageBundleEntry;
	fellBackToRaw: boolean;
	error?: string;
}

export interface FastSubresourceTask {
	url: string;
	entryType: number;
	priority?: number;
}

export interface FastSubresourceFetchResult<T> {
	completed: Array<{ task: FastSubresourceTask; value: T; elapsedMs: number }>;
	deferredLazy: Array<{
		task: FastSubresourceTask;
		reason: 'timeout' | 'error';
	}>;
	elapsedMs: number;
}

const textDecoder = new TextDecoder();

/**
 * Format requester viewport & DPR into encrypted Page Bundle request headers.
 */
export function buildViewportRequestHeaders(
	viewport: Partial<SsrViewportConfig>,
): Array<[string, string]> {
	const rawWidth = Number(viewport.width ?? DEFAULT_SSR_VIEWPORT.width);
	const width = Math.max(
		100,
		Math.min(
			16384,
			Math.round(
				Number.isFinite(rawWidth) ? rawWidth : DEFAULT_SSR_VIEWPORT.width,
			),
		),
	);
	const rawHeight = Number(viewport.height ?? DEFAULT_SSR_VIEWPORT.height);
	const height = Math.max(
		100,
		Math.min(
			16384,
			Math.round(
				Number.isFinite(rawHeight) ? rawHeight : DEFAULT_SSR_VIEWPORT.height,
			),
		),
	);
	const rawDpr = Number(viewport.dpr ?? DEFAULT_SSR_VIEWPORT.dpr);
	const dpr = Math.max(
		0.5,
		Math.min(8, Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1),
	);
	const dprText = Number.isInteger(dpr) ? String(dpr) : dpr.toFixed(2);
	let vpHeader = `${width}x${height};dpr=${dprText}`;
	const screenWidth = viewport.screenWidth;
	const screenHeight = viewport.screenHeight;
	if (screenWidth !== undefined && screenHeight !== undefined) {
		const rawSw = Number(screenWidth);
		const rawSh = Number(screenHeight);
		if (Number.isFinite(rawSw) && Number.isFinite(rawSh)) {
			const sw = Math.max(100, Math.min(16384, Math.round(rawSw)));
			const sh = Math.max(100, Math.min(16384, Math.round(rawSh)));
			vpHeader += `;sw=${sw};sh=${sh}`;
		}
	}
	const out: Array<[string, string]> = [
		['x-stomp-viewport', vpHeader],
		['Sec-CH-Viewport-Width', String(width)],
		['Sec-CH-Viewport-Height', String(height)],
		['Sec-CH-DPR', dprText],
	];
	if (viewport.colorScheme) {
		out.push(['Sec-CH-Prefers-Color-Scheme', viewport.colorScheme]);
	}
	if (viewport.reducedMotion) {
		out.push(['Sec-CH-Prefers-Reduced-Motion', viewport.reducedMotion]);
	}
	if (viewport.prefersReducedTransparency) {
		out.push([
			'Sec-CH-Prefers-Reduced-Transparency',
			viewport.prefersReducedTransparency,
		]);
	}
	return out;
}

/**
 * Parse requester viewport dimensions, screen resolution & DPR from Page Bundle request headers.
 */
function isRuntimeWs(s: string, i: number): boolean {
	const c = s.charCodeAt(i);
	if (c === 32 || (c >= 9 && c <= 13)) return true;
	return c > 127 && /\s/.test(s[i]);
}

function parseAsciiDigitsRange(s: string, start: number, end: number): number {
	if (start >= end) return -1;
	let val = 0;
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return -1;
		val = val * 10 + (c - 48);
	}
	return val;
}

function parseDimsPair(s: string): [number, number] | null {
	const len = s.length;
	if (len < 3) return null;
	let xIdx = -1;
	for (let i = 1; i < len - 1; i++) {
		const c = s.charCodeAt(i);
		if (c === 120 || c === 88) {
			xIdx = i;
			break;
		}
	}
	if (xIdx === -1) return null;
	const w = parseAsciiDigitsRange(s, 0, xIdx);
	if (w < 0) return null;
	const h = parseAsciiDigitsRange(s, xIdx + 1, len);
	if (h < 0) return null;
	return [w, h];
}

function parseDprValue(s: string, start: number, end: number): number {
	if (start >= end) return -1;
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if ((c < 48 || c > 57) && c !== 46) return -1;
	}
	const d = Number(s.slice(start, end));
	return Number.isFinite(d) ? d : -1;
}

export function parseViewportRequestHeaders(
	headers: ReadonlyArray<readonly [string, string]>,
): SsrViewportConfig {
	const out: SsrViewportConfig = { ...DEFAULT_SSR_VIEWPORT };
	for (const [rawKey, rawVal] of headers) {
		let key: string;
		switch (rawKey.length) {
			case 3:
				if (rawKey === 'dpr') key = 'dpr';
				else if ((rawKey.charCodeAt(0) | 32) === 100)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 10:
				if (rawKey === 'sec-ch-dpr') key = 'sec-ch-dpr';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 14:
				if (rawKey === 'x-stomp-screen') key = 'x-stomp-screen';
				else if ((rawKey.charCodeAt(0) | 32) === 120)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 16:
				if (rawKey === 'x-stomp-viewport') key = 'x-stomp-viewport';
				else if ((rawKey.charCodeAt(0) | 32) === 120)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 21:
				if (rawKey === 'sec-ch-viewport-width') key = 'sec-ch-viewport-width';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 22:
				if (rawKey === 'sec-ch-viewport-height') key = 'sec-ch-viewport-height';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 27:
				if (rawKey === 'sec-ch-prefers-color-scheme')
					key = 'sec-ch-prefers-color-scheme';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 29:
				if (rawKey === 'sec-ch-prefers-reduced-motion')
					key = 'sec-ch-prefers-reduced-motion';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			case 35:
				if (rawKey === 'sec-ch-prefers-reduced-transparency')
					key = 'sec-ch-prefers-reduced-transparency';
				else if ((rawKey.charCodeAt(0) | 32) === 115)
					key = rawKey.toLowerCase();
				else continue;
				break;
			default:
				continue;
		}
		if (key === 'x-stomp-viewport') {
			const val = rawVal.trim();
			let start = 0;
			for (;;) {
				const semi = val.indexOf(';', start);
				const p = (
					semi === -1 ? val.slice(start) : val.slice(start, semi)
				).trim();
				const len = p.length;
				if (
					len >= 5 &&
					(p.charCodeAt(0) | 32) === 100 &&
					(p.charCodeAt(1) | 32) === 112 &&
					(p.charCodeAt(2) | 32) === 114 &&
					p.charCodeAt(3) === 61
				) {
					const d = parseDprValue(p, 4, len);
					if (d > 0 && d <= 8) out.dpr = d;
				} else if (
					len >= 4 &&
					(p.charCodeAt(0) | 32) === 115 &&
					(p.charCodeAt(1) | 32) === 119 &&
					p.charCodeAt(2) === 61
				) {
					const sw = parseAsciiDigitsRange(p, 3, len);
					if (sw >= 100 && sw <= 16384) out.screenWidth = sw;
				} else if (
					len >= 4 &&
					(p.charCodeAt(0) | 32) === 115 &&
					(p.charCodeAt(1) | 32) === 104 &&
					p.charCodeAt(2) === 61
				) {
					const sh = parseAsciiDigitsRange(p, 3, len);
					if (sh >= 100 && sh <= 16384) out.screenHeight = sh;
				} else {
					const dims = parseDimsPair(p);
					if (dims) {
						const w = dims[0];
						const h = dims[1];
						if (w >= 100 && w <= 16384 && h >= 100 && h <= 16384) {
							out.width = w;
							out.height = h;
						}
					}
				}
				if (semi === -1) break;
				start = semi + 1;
			}
		} else if (key === 'x-stomp-screen') {
			const dims = parseDimsPair(rawVal.trim());
			if (dims) {
				const sw = dims[0];
				const sh = dims[1];
				if (sw >= 100 && sw <= 16384 && sh >= 100 && sh <= 16384) {
					out.screenWidth = sw;
					out.screenHeight = sh;
				}
			}
		} else if (key === 'sec-ch-viewport-width') {
			const w = Number(rawVal.trim());
			if (Number.isFinite(w) && w >= 100 && w <= 16384) {
				out.width = Math.round(w);
			}
		} else if (key === 'sec-ch-viewport-height') {
			const h = Number(rawVal.trim());
			if (Number.isFinite(h) && h >= 100 && h <= 16384) {
				out.height = Math.round(h);
			}
		} else if (key === 'sec-ch-dpr' || key === 'dpr') {
			const d = Number(rawVal.trim());
			if (Number.isFinite(d) && d > 0 && d <= 8) {
				out.dpr = d;
			}
		} else if (key === 'sec-ch-prefers-color-scheme') {
			if (rawVal === 'dark' || rawVal === 'light') {
				out.colorScheme = rawVal;
			} else {
				const scheme = rawVal.trim().toLowerCase();
				if (scheme === 'dark' || scheme === 'light') {
					out.colorScheme = scheme;
				}
			}
		} else if (key === 'sec-ch-prefers-reduced-motion') {
			if (rawVal === 'reduce' || rawVal === 'no-preference') {
				out.reducedMotion = rawVal;
			} else {
				const motion = rawVal.trim().toLowerCase();
				if (motion === 'reduce' || motion === 'no-preference') {
					out.reducedMotion = motion;
				}
			}
		} else if (key === 'sec-ch-prefers-reduced-transparency') {
			if (rawVal === 'reduce' || rawVal === 'no-preference') {
				out.prefersReducedTransparency = rawVal;
			} else {
				const transparency = rawVal.trim().toLowerCase();
				if (transparency === 'reduce' || transparency === 'no-preference') {
					out.prefersReducedTransparency = transparency;
				}
			}
		}
	}
	return out;
}

/**
 * Select the best URL from an HTML `srcset` attribute for a given viewport + DPR.
 */
export function selectSrcsetCandidate(
	srcset: string,
	viewport: SsrViewportConfig,
): string | null {
	const targetW = viewport.width * Math.max(1, viewport.dpr);
	const targetX = Math.max(1, viewport.dpr);

	let hasWidth = false;
	let bestW = Infinity;
	let bestWStart = -1;
	let bestWEnd = -1;
	let maxW = -Infinity;
	let maxWStart = -1;
	let maxWEnd = -1;

	let hasDensity = false;
	let bestX = Infinity;
	let bestXStart = -1;
	let bestXEnd = -1;
	let maxX = -Infinity;
	let maxXStart = -1;
	let maxXEnd = -1;

	let pos = 0;
	const len = srcset.length;
	while (pos < len) {
		while (
			pos < len &&
			(srcset.charCodeAt(pos) <= 32 || srcset.charCodeAt(pos) === 44)
		) {
			pos++;
		}
		if (pos >= len) break;
		const urlStart = pos;
		while (pos < len && srcset.charCodeAt(pos) > 32) pos++;
		let urlEnd = pos;
		let hadTrailingComma = false;
		while (urlEnd > urlStart && srcset.charCodeAt(urlEnd - 1) === 44) {
			urlEnd--;
			hadTrailingComma = true;
		}
		let sp = pos;
		let b = pos;
		if (!hadTrailingComma) {
			let parenDepth = 0;
			let dPos = pos;
			while (dPos < len) {
				const ch = srcset.charCodeAt(dPos);
				if (ch === 40) {
					parenDepth++;
				} else if (ch === 41) {
					if (parenDepth > 0) parenDepth--;
				} else if (ch === 44 && parenDepth === 0) {
					break;
				}
				dPos++;
			}
			b = dPos;
			pos = dPos < len ? dPos + 1 : len;
			while (sp < b && srcset.charCodeAt(sp) <= 32) sp++;
			while (b > sp && srcset.charCodeAt(b - 1) <= 32) b--;
		}
		if (urlStart < urlEnd) {
			let dEnd = sp;
			while (dEnd < b && srcset.charCodeAt(dEnd) > 32) dEnd++;
			let isWidth = false;
			let val = 1;
			if (dEnd > sp + 1) {
				const last = srcset.charCodeAt(dEnd - 1);
				const descEnd = dEnd - 1;
				if (last === 119 || last === 87) {
					let w = 0;
					let isInt = descEnd - sp <= 15;
					if (isInt) {
						for (let di = sp; di < descEnd; di++) {
							const dc = srcset.charCodeAt(di);
							if (dc < 48 || dc > 57) {
								isInt = false;
								break;
							}
							w = w * 10 + (dc - 48);
						}
					}
					if (!isInt) w = Number(srcset.slice(sp, descEnd));
					if (Number.isFinite(w) && w > 0) {
						isWidth = true;
						val = w;
					}
				} else if (last === 120 || last === 88) {
					let x = 0;
					let isInt = descEnd - sp <= 15;
					if (isInt) {
						for (let di = sp; di < descEnd; di++) {
							const dc = srcset.charCodeAt(di);
							if (dc < 48 || dc > 57) {
								isInt = false;
								break;
							}
							x = x * 10 + (dc - 48);
						}
					}
					if (!isInt) x = Number(srcset.slice(sp, descEnd));
					if (Number.isFinite(x) && x > 0) {
						val = x;
					}
				}
			}
			if (isWidth) {
				hasWidth = true;
				if (val >= targetW) {
					if (val < bestW) {
						bestW = val;
						bestWStart = urlStart;
						bestWEnd = urlEnd;
					}
				} else if (bestW === Infinity && val >= maxW) {
					maxW = val;
					maxWStart = urlStart;
					maxWEnd = urlEnd;
				}
			} else if (!hasWidth) {
				hasDensity = true;
				if (val >= targetX) {
					if (val < bestX) {
						bestX = val;
						bestXStart = urlStart;
						bestXEnd = urlEnd;
					}
				} else if (bestX === Infinity && val >= maxX) {
					maxX = val;
					maxXStart = urlStart;
					maxXEnd = urlEnd;
				}
			}
		}
	}

	if (hasWidth) {
		return bestW !== Infinity
			? srcset.slice(bestWStart, bestWEnd)
			: srcset.slice(maxWStart, maxWEnd);
	}
	if (hasDensity) {
		return bestX !== Infinity
			? srcset.slice(bestXStart, bestXEnd)
			: srcset.slice(maxXStart, maxXEnd);
	}
	return null;
}

const NOT_PLAIN_JSON = Symbol('notPlainJson');

function clonePlainJson(
	value: unknown,
	maxDepth: number,
	seen?: WeakSet<object>,
): unknown {
	if (value === null || value === undefined) return value;
	const t = typeof value;
	if (t === 'boolean' || t === 'string') return value;
	if (t === 'number') return Number.isFinite(value) ? value : null;
	if (t === 'bigint') return NOT_PLAIN_JSON;
	if (t === 'function' || t === 'symbol') return undefined;
	if (maxDepth <= 0) return undefined;

	const obj = value as object;
	if (seen?.has(obj)) return undefined;

	// Skip VirtualDOM nodes / EventTargets / Window-like objects.
	const rec = obj as Record<string, unknown>;
	if (
		typeof rec.nodeType === 'number' &&
		typeof rec.nodeId === 'number' &&
		'ownerDocument' in rec
	) {
		return undefined;
	}
	if (rec.window === obj || rec.self === obj) {
		return undefined;
	}

	const isArr = Array.isArray(obj);
	if (!isArr) {
		if (obj instanceof Date) {
			if (Object.prototype.hasOwnProperty.call(rec, 'toJSON')) {
				return NOT_PLAIN_JSON;
			}
			const ts = obj.getTime();
			return Number.isFinite(ts) && Math.abs(ts) <= 8.64e15
				? obj.toISOString()
				: null;
		}
		if ('toJSON' in rec) return NOT_PLAIN_JSON;
		const tag = Object.prototype.toString.call(obj);
		if (tag !== '[object Object]') {
			return undefined;
		}
	} else if (
		Object.getPrototypeOf(obj) !== Array.prototype ||
		'toJSON' in rec
	) {
		return NOT_PLAIN_JSON;
	}

	let added = false;
	try {
		if (isArr) {
			const limit = Math.min(obj.length, 512);
			const out = new Array<unknown>(limit);
			for (let i = 0; i < limit; i++) {
				const item = obj[i];
				if (item === null || item === undefined) {
					out[i] = null;
					continue;
				}
				const it = typeof item;
				if (it === 'boolean' || it === 'string') {
					out[i] = item;
					continue;
				}
				if (it === 'number') {
					out[i] = Number.isFinite(item) ? item : null;
					continue;
				}
				if (it === 'bigint') return NOT_PLAIN_JSON;
				if (it !== 'object') {
					out[i] = null;
					continue;
				}
				if (!added) {
					if (!seen) seen = new WeakSet<object>();
					seen.add(obj);
					added = true;
				}
				const cloned = clonePlainJson(item, maxDepth - 1, seen);
				if (cloned === NOT_PLAIN_JSON) return NOT_PLAIN_JSON;
				out[i] = cloned === undefined ? null : cloned;
			}
			return out;
		}
		const out: Record<string, unknown> = {};
		let keyCount = 0;
		for (const k in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
			if (keyCount >= 256) break;
			keyCount++;
			let propVal: unknown;
			try {
				propVal = rec[k];
			} catch {
				continue;
			}
			let cloned: unknown;
			if (propVal === null) {
				cloned = null;
			} else if (propVal === undefined) {
				continue;
			} else {
				const pt = typeof propVal;
				if (pt === 'boolean' || pt === 'string') {
					cloned = propVal;
				} else if (pt === 'number') {
					cloned = Number.isFinite(propVal) ? propVal : null;
				} else if (pt === 'bigint') {
					return NOT_PLAIN_JSON;
				} else if (pt !== 'object') {
					continue;
				} else {
					if (!added) {
						if (!seen) seen = new WeakSet<object>();
						seen.add(obj);
						added = true;
					}
					cloned = clonePlainJson(propVal, maxDepth - 1, seen);
					if (cloned === NOT_PLAIN_JSON) return NOT_PLAIN_JSON;
					if (cloned === undefined) continue;
				}
			}
			if (k === '__proto__') {
				Object.defineProperty(out, k, {
					value: cloned,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} else {
				out[k] = cloned;
			}
		}
		return out;
	} finally {
		if (added) seen!.delete(obj);
	}
}

/**
 * Safely JSON-clone arbitrary JS values with circular-reference protection,
 * stripping functions, symbols, and non-serializable DOM/host objects.
 */
export function safeJsonClone(
	value: unknown,
	maxDepth = 8,
	seen?: WeakSet<object>,
): unknown {
	const cloned = clonePlainJson(value, maxDepth, seen);
	if (cloned !== NOT_PLAIN_JSON) return cloned;
	const serialized = JSON.stringify(value);
	return serialized === undefined ? undefined : JSON.parse(serialized);
}

function readStorageEntries(
	globalObj: Record<string, unknown>,
	key: 'localStorage' | 'sessionStorage',
): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	try {
		const storage = globalObj[key] as
			| {
					length?: number;
					key?: (i: number) => string | null;
					getItem?: (k: string) => string | null;
			  }
			| undefined;
		if (
			!storage ||
			typeof storage.length !== 'number' ||
			typeof storage.key !== 'function' ||
			typeof storage.getItem !== 'function'
		) {
			return out;
		}
		const len = Math.min(storage.length, 512);
		for (let i = 0; i < len; i++) {
			const k = storage.key(i);
			if (k === null) continue;
			const v = storage.getItem(k);
			if (v !== null) {
				if (k === '__proto__') {
					Object.defineProperty(out, k, {
						value: v,
						enumerable: true,
						writable: true,
						configurable: true,
					});
				} else {
					out[k] = v;
				}
			}
		}
	} catch {
		// Ignore storage access errors.
	}
	return out;
}

function normalizeSubresources(
	input?: ServerRenderOptions['subresources'],
): Map<string, string> {
	const map = new Map<string, string>();
	if (!input) return map;
	if (input instanceof Map) {
		for (const [url, rec] of input) {
			if (typeof rec === 'string') {
				map.set(url, rec);
			} else if (rec && typeof rec === 'object') {
				const text =
					typeof rec.body === 'string'
						? rec.body
						: textDecoder.decode(rec.body);
				map.set(url, text);
			}
		}
		return map;
	}
	const hasOwn = Object.prototype.hasOwnProperty;
	for (const url in input) {
		if (!hasOwn.call(input, url)) continue;
		const rec = input[url];
		if (typeof rec === 'string') {
			map.set(url, rec);
		} else if (rec && typeof rec === 'object') {
			const text =
				typeof rec.body === 'string' ? rec.body : textDecoder.decode(rec.body);
			map.set(url, text);
		}
	}
	return map;
}

function isInternalSsrGlobalKey(key: string): boolean {
	switch (key.length) {
		case 12:
			return key === '__vdom_env__';
		case 14:
			return key === '__vdom_scope__';
		case 17:
			return (
				key === '__vdom_fn_table__' ||
				key === '__stomp_closure__' ||
				key === '__stomp_exports__'
			);
		case 20:
			return key === '__stomp_fn_sources__' || key === '__vdom_register_fn__';
		case 21:
			return key === '__vdom_make_closure__';
		default:
			return false;
	}
}

/**
 * Execute initial page HTML + JS server-side inside a bounded `VdomWorkerRuntime`,
 * suspend the cyclic JS heap + closures + DOM refs + event listeners + pending
 * timers right after `DOMContentLoaded`, and encode `ENTRY_DOM_SNAPSHOT` (9) +
 * `ENTRY_STATE_HYDRATE` (10) wire entries.
 */
export async function renderPageServerSide(
	options: ServerRenderOptions,
): Promise<ServerRenderResult> {
	const startedAt = Date.now();
	const rawSsrBudgetMs = options.ssrBudgetMs ?? DEFAULT_SSR_BUDGET_MS;
	const ssrBudgetMs = Math.min(
		0x7fffffff,
		Math.max(
			10,
			Number.isFinite(rawSsrBudgetMs) ? rawSsrBudgetMs : DEFAULT_SSR_BUDGET_MS,
		),
	);
	const maxHtmlBytes = options.maxHtmlBytes ?? DEFAULT_SSR_MAX_HTML_BYTES;
	const enableHeapSuspend = options.enableHeapSuspend !== false;
	const optVp = options.viewport;
	const viewport: SsrViewportConfig = {
		width: optVp?.width ?? DEFAULT_SSR_VIEWPORT.width,
		height: optVp?.height ?? DEFAULT_SSR_VIEWPORT.height,
		dpr: optVp?.dpr ?? DEFAULT_SSR_VIEWPORT.dpr,
	};
	if (optVp) {
		if (optVp.screenWidth !== undefined)
			viewport.screenWidth = optVp.screenWidth;
		if (optVp.screenHeight !== undefined)
			viewport.screenHeight = optVp.screenHeight;
		if (optVp.colorScheme) viewport.colorScheme = optVp.colorScheme;
		if (optVp.reducedMotion) viewport.reducedMotion = optVp.reducedMotion;
		if (optVp.forcedColors) viewport.forcedColors = optVp.forcedColors;
		if (optVp.prefersContrast) viewport.prefersContrast = optVp.prefersContrast;
		if (optVp.prefersReducedTransparency)
			viewport.prefersReducedTransparency = optVp.prefersReducedTransparency;
		if (optVp.invertedColors) viewport.invertedColors = optVp.invertedColors;
		if (optVp.colorGamut) viewport.colorGamut = optVp.colorGamut;
		if (optVp.hover) viewport.hover = optVp.hover;
		if (optVp.anyHover) viewport.anyHover = optVp.anyHover;
		if (optVp.pointer) viewport.pointer = optVp.pointer;
		if (optVp.anyPointer) viewport.anyPointer = optVp.anyPointer;
	}

	const subresourceMap = normalizeSubresources(options.subresources);
	const cookieWrites: string[] = [];
	const trackedTimers = new Map<unknown, TrackedTimerRecord>();
	const realTimerIds = new Set<ReturnType<typeof setTimeout>>();
	const realIntervalIds = new Set<ReturnType<typeof setInterval>>();

	let loadCompleted = false;
	let budgetExceeded = false;
	let resolveLoadDone!: () => void;
	const loadDonePromise = new Promise<void>((resolve) => {
		resolveLoadDone = resolve;
	});

	const makeFallbackResult = (
		abortedByBudget: boolean,
		error?: string,
	): ServerRenderResult => {
		const elapsed = Math.max(0, Date.now() - startedAt);
		const snapshot: DomSnapshotPayload = {
			version: 1,
			html: options.html,
			title: '',
			finalUrl: options.url,
			executedScripts: [],
			inlineStyles: [],
			ssrNodeCount: 0,
		};
		const state: StateHydratePayload = {
			version: 1,
			executedScripts: [],
			globals: {},
			storage: { localStorage: {}, sessionStorage: {} },
			cookies: [],
			pendingTimers: [],
			stats: {
				ssrMs: elapsed,
				scriptsExecuted: 0,
				domMutations: 0,
			},
		};
		if (abortedByBudget) state.stats.abortedByBudget = true;
		const urlHash = fnv1a64UrlHash(options.url);
		return {
			snapshot,
			state,
			snapshotEntry: {
				entryType: PB_ENTRY_TYPE.DOM_SNAPSHOT,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash,
				finalUrl: options.url,
				contentType: 'application/json',
				headers: [['x-stomp-ssr', '0']],
				payload: encodeDomSnapshotPayload(snapshot),
			},
			stateEntry: {
				entryType: PB_ENTRY_TYPE.STATE_HYDRATE,
				encoding: PB_ENCODING_RAW,
				status: 200,
				urlHash,
				finalUrl: options.url,
				contentType: 'application/json',
				headers: [],
				payload: encodeStateHydratePayload(state),
			},
			fellBackToRaw: true,
			error,
		};
	};

	const runtime = new VdomWorkerRuntime(
		(msg: unknown) => {
			let payload: Record<string, unknown> | null = null;
			if (isWireFrame(msg)) {
				try {
					const frame = decodeWireFrame(msg);
					if (
						frame.opcode === WIRE_OP.CUSTOM &&
						frame.payload &&
						typeof frame.payload === 'object'
					) {
						payload = frame.payload as Record<string, unknown>;
					}
				} catch {
					return;
				}
			} else if (msg && typeof msg === 'object') {
				payload = msg as Record<string, unknown>;
			}
			if (!payload) return;
			const kind = payload.kind ?? payload.type;
			if (kind === 'COOKIE_CHANGE') {
				const raw =
					typeof payload.rawCookie === 'string' && payload.rawCookie
						? payload.rawCookie
						: typeof payload.cookie === 'string'
							? payload.cookie
							: '';
				if (raw) cookieWrites.push(raw);
			} else if (kind === 'LOAD_STATE' && payload.loading === false) {
				if (!loadCompleted) {
					loadCompleted = true;
					resolveLoadDone();
				}
			}
		},
		{
			useWireProtocol: false,
			evalTimeoutMs: ssrBudgetMs,
			ssrSuspendMode: enableHeapSuspend,
			ssrDeadlineMs: startedAt + ssrBudgetMs,
			onSsrBudgetExceeded: () => {
				budgetExceeded = true;
				resolveLoadDone();
			},
			fetchResource: async (resUrl, init) => {
				const direct = subresourceMap.get(resUrl);
				if (direct !== undefined) return direct;
				try {
					const norm = new URL(resUrl, options.url).href;
					const resolved = subresourceMap.get(norm);
					if (resolved !== undefined) return resolved;
				} catch {
					// Ignore invalid URL.
				}
				if (options.fetchResource) {
					return options.fetchResource(resUrl, init);
				}
				throw new Error(`SSR subresource not bundled: ${resUrl}`);
			},
		},
	);

	let budgetTimer: ReturnType<typeof setTimeout> | null = null;
	try {
		// 1. Initialize virtual realm with exact requester screen/viewport + DPR + media env.
		const screenW = viewport.screenWidth ?? viewport.width;
		const screenH = viewport.screenHeight ?? viewport.height;
		const initMsg: Record<string, unknown> = {
			type: 'INIT',
			tabId: `ssr-${startedAt}`,
			url: options.url,
			initialCookies: options.initialCookies ?? '',
			devicePixelRatio: viewport.dpr,
			screen: {
				width: screenW,
				height: screenH,
				availWidth: screenW,
				availHeight: screenH,
				colorDepth: 24,
				pixelDepth: 24,
			},
		};
		if (viewport.colorScheme) initMsg.colorScheme = viewport.colorScheme;
		if (viewport.reducedMotion) initMsg.reducedMotion = viewport.reducedMotion;
		if (viewport.forcedColors) initMsg.forcedColors = viewport.forcedColors;
		if (viewport.prefersContrast)
			initMsg.prefersContrast = viewport.prefersContrast;
		if (viewport.prefersReducedTransparency)
			initMsg.prefersReducedTransparency = viewport.prefersReducedTransparency;
		if (viewport.invertedColors)
			initMsg.invertedColors = viewport.invertedColors;
		if (viewport.colorGamut) initMsg.colorGamut = viewport.colorGamut;
		if (viewport.hover) initMsg.hover = viewport.hover;
		if (viewport.anyHover) initMsg.anyHover = viewport.anyHover;
		if (viewport.pointer) initMsg.pointer = viewport.pointer;
		if (viewport.anyPointer) initMsg.anyPointer = viewport.anyPointer;
		if (options.hostEnv) Object.assign(initMsg, options.hostEnv);
		runtime.handleMessage(
			initMsg as unknown as Parameters<typeof runtime.handleMessage>[0],
		);

		// Sync viewport dimensions immediately so innerWidth/innerHeight/matchMedia/IntersectionObserver match.
		runtime.handleMessage(
			encodeWireFrame(WIRE_OP.CUSTOM, {
				kind: 'VIEWPORT_RESIZE',
				type: 'VIEWPORT_RESIZE',
				width: viewport.width,
				height: viewport.height,
				dpr: viewport.dpr,
				initial: true,
			}),
		);

		const initRealm = runtime.realmInstance;
		const baselineGlobalKeys = new Set<string>(
			initRealm ? Object.keys(initRealm.globalThis) : [],
		);

		// 2. Wrap setTimeout/setInterval on the newly created realm inside LOAD_HTML
		//    by hooking them right after handleLoadHtml creates the document realm.
		//    Note: `handleMessage({ type: 'INIT', html })` uses the INIT realm directly
		//    so we can wrap timers BEFORE scripts execute!
		if (initRealm) {
			const g = initRealm.globalThis as Record<string, unknown>;
			let nextTimerSeq = 1;
			g.setTimeout = (
				cb: unknown,
				delay?: number,
				...args: unknown[]
			): number => {
				const id = nextTimerSeq++;
				const rawDelay = Number(delay);
				const delayMs = Number.isFinite(rawDelay)
					? Math.min(0x7fffffff, Math.max(0, rawDelay))
					: 0;
				const record: TrackedTimerRecord = {
					id,
					kind: 'timeout',
					delayMs,
					scheduledAt: Date.now(),
					callback: cb,
					args,
				};
				trackedTimers.set(id, record);
				// Only fire immediate micro-delay timers (0ms) during SSR if still within budget;
				// longer timers are suspended and resumed on the client with remainingMs!
				if (delayMs === 0 && Date.now() < startedAt + ssrBudgetMs) {
					const handle = setTimeout(() => {
						realTimerIds.delete(handle);
						if (
							!trackedTimers.has(id) ||
							budgetExceeded ||
							runtime.isDisposed
						) {
							return;
						}
						trackedTimers.delete(id);
						if (typeof cb === 'function') {
							try {
								(cb as (...a: unknown[]) => void)(...args);
							} catch {
								// Ignore guest timer error during SSR.
							}
						}
					}, 0);
					realTimerIds.add(handle);
				}
				return id;
			};
			g.clearTimeout = (id: unknown): void => {
				trackedTimers.delete(id);
			};
			g.setInterval = (
				cb: unknown,
				delay?: number,
				...args: unknown[]
			): number => {
				const id = nextTimerSeq++;
				const rawDelay = Number(delay);
				const delayMs = Number.isFinite(rawDelay)
					? Math.min(0x7fffffff, Math.max(10, rawDelay))
					: 10;
				trackedTimers.set(id, {
					id,
					kind: 'interval',
					delayMs,
					scheduledAt: Date.now(),
					callback: cb,
					args,
				});
				return id;
			};
			g.clearInterval = (id: unknown): void => {
				trackedTimers.delete(id);
			};
		}

		// Trigger HTML parse + script execution inside the already-configured INIT realm.
		const runtimeInternal = runtime as unknown as {
			loadHtmlInternal: (html: string) => void;
		};
		runtimeInternal.loadHtmlInternal(options.html);

		// Wait for DOMContentLoaded + load (or strict ssrBudgetMs timeout).
		const budgetPromise = new Promise<void>((resolve) => {
			budgetTimer = setTimeout(() => {
				budgetExceeded = true;
				resolve();
			}, ssrBudgetMs);
		});
		await Promise.race([loadDonePromise, budgetPromise]);
		if (budgetTimer !== null) {
			clearTimeout(budgetTimer);
			budgetTimer = null;
		}

		// Allow one microtask turn for Promise.then() callbacks resolved during DOMContentLoaded.
		if (!budgetExceeded && !runtime.getSsrBudgetExceeded()) {
			await Promise.resolve();
			await Promise.resolve();
		}

		if (budgetExceeded || runtime.getSsrBudgetExceeded()) {
			return makeFallbackResult(true, 'SSR execution exceeded ssrBudgetMs');
		}

		const doc = runtime.document;
		const realm = runtime.realmInstance;
		if (!doc || !realm) {
			return makeFallbackResult(false, 'SSR runtime document unavailable');
		}

		// 3. Stamp data-stomp-ssr="1" and data-stomp-ssr-node="<nodeId>" on every element.
		if (doc.documentElement) {
			doc.documentElement.setAttribute('data-stomp-ssr', '1');
		}
		const ssrNodeCount = stampSsrNodeIds(doc);

		// Collect inline <style> blocks.
		const inlineStyles: string[] = [];
		const styleEls = doc.getElementsByTagName('style');
		for (let i = 0; i < styleEls.length; i++) {
			const text = styleEls[i].textContent.trim();
			if (text) inlineStyles.push(text);
		}

		// Serialize rendered DOM tree to clean HTML.
		const renderedHtml = doc.documentElement
			? `<!doctype html>${serializeNode(doc.documentElement)}`
			: serializeChildren(doc);

		if (renderedHtml.length > maxHtmlBytes) {
			return makeFallbackResult(
				true,
				`SSR snapshot HTML ${renderedHtml.length} exceeds maxHtmlBytes ${maxHtmlBytes}`,
			);
		}

		const globalObj = realm.globalThis as Record<string, unknown>;
		const now = Date.now();
		const executedScripts = runtime.getExecutedScriptKeys();

		// 4. Suspend full cyclic heap graph + AST-lifted closures + DOM refs + listeners + timers.
		let heapSnapshot: SerializedHeapSnapshot | undefined;
		if (enableHeapSuspend) {
			const pendingTimers = new Array(trackedTimers.size);
			let tIdx = 0;
			for (const t of trackedTimers.values()) pendingTimers[tIdx++] = t;
			heapSnapshot = suspendHeap({
				globalObject: globalObj,
				document: doc,
				baselineGlobalKeys,
				pendingTimers,
				now,
			});
		}

		// 5. Also capture plain JSON-safe globals diff (for SW mode / non-heap consumers).
		const globals: Record<string, unknown> = Object.create(null);
		const hasOwn = Object.prototype.hasOwnProperty;
		for (const key in globalObj) {
			if (!hasOwn.call(globalObj, key)) continue;
			if (baselineGlobalKeys.has(key) || isInternalSsrGlobalKey(key)) {
				continue;
			}
			let val: unknown;
			try {
				val = globalObj[key];
			} catch {
				continue;
			}
			let cloned: unknown;
			try {
				cloned = safeJsonClone(val);
			} catch {
				continue;
			}
			if (cloned !== undefined) {
				globals[key] = cloned;
			}
		}

		// 6. Capture localStorage, sessionStorage, cookies, and pending timer metadata.
		const localStorageDiff = readStorageEntries(globalObj, 'localStorage');
		const sessionStorageDiff = readStorageEntries(globalObj, 'sessionStorage');

		const pendingTimersMeta: SerializedPendingTimer[] = [];
		for (const t of trackedTimers.values()) {
			const elapsed = Math.max(0, now - t.scheduledAt);
			const remainingMs = Math.max(0, Math.round(t.delayMs - elapsed));
			pendingTimersMeta.push({
				kind: t.kind,
				delayMs: t.delayMs,
				remainingMs,
			});
		}

		const elapsedMs = Math.max(0, Date.now() - startedAt);
		const snapshot: DomSnapshotPayload = {
			version: 1,
			html: renderedHtml,
			title: doc.title || '',
			finalUrl: options.url,
			executedScripts,
			inlineStyles,
			ssrNodeCount,
		};
		const state: StateHydratePayload = {
			version: 1,
			executedScripts,
			globals,
			storage: {
				localStorage: localStorageDiff,
				sessionStorage: sessionStorageDiff,
			},
			cookies: cookieWrites,
			pendingTimers: pendingTimersMeta,
			stats: {
				ssrMs: elapsedMs,
				scriptsExecuted: executedScripts.length,
				domMutations: runtime.getDomMutationCount(),
			},
		};
		if (heapSnapshot) state.heap = heapSnapshot;

		const urlHash = fnv1a64UrlHash(options.url);
		const snapshotEntry: PageBundleEntry = {
			entryType: PB_ENTRY_TYPE.DOM_SNAPSHOT,
			encoding: PB_ENCODING_RAW,
			status: 200,
			urlHash,
			finalUrl: options.url,
			contentType: 'application/json',
			headers: [
				['x-stomp-ssr', '1'],
				['x-stomp-ssr-ms', String(elapsedMs)],
			],
			payload: encodeDomSnapshotPayload(snapshot),
		};
		const stateEntry: PageBundleEntry = {
			entryType: PB_ENTRY_TYPE.STATE_HYDRATE,
			encoding: PB_ENCODING_RAW,
			status: 200,
			urlHash,
			finalUrl: options.url,
			contentType: 'application/json',
			headers: [],
			payload: encodeStateHydratePayload(state),
		};

		return {
			snapshot,
			state,
			snapshotEntry,
			stateEntry,
			fellBackToRaw: false,
		};
	} catch (err) {
		return makeFallbackResult(
			budgetExceeded || runtime.getSsrBudgetExceeded(),
			err instanceof Error ? err.message : String(err),
		);
	} finally {
		if (budgetTimer !== null) {
			clearTimeout(budgetTimer);
		}
		for (const id of realTimerIds) clearTimeout(id);
		for (const id of realIntervalIds) clearInterval(id);
		realTimerIds.clear();
		realIntervalIds.clear();
		trackedTimers.clear();
		runtime.dispose();
	}
}

/**
 * Client-side resumable hydration helper: loads a server-rendered
 * `DomSnapshotPayload` and `StateHydratePayload` directly into a
 * `VdomWorkerRuntime`, resurrecting storage, cookies, globals, cyclic heap
 * objects, lifted closures, DOM event listeners, and pending timers while
 * skipping already-executed boot scripts.
 */
export function hydrateResumableState(
	runtime: VdomWorkerRuntime,
	snapshot: DomSnapshotPayload,
	state: StateHydratePayload,
): ResumeHeapResult | null {
	runtime.handleMessage({
		type: 'LOAD_HTML',
		url: snapshot.finalUrl,
		html: snapshot.html,
		ssrState: state,
	});
	return runtime.getLastResumeResult();
}

/**
 * High-concurrency parallel subresource fetcher with priority ordering and
 * tight per-asset + total fast-path deadlines so slow or below-the-fold assets
 * NEVER stall the 1-RTT bundle (spilling cleanly to client-side lazy loading).
 */
export async function fetchSubresourcesFast<T>(
	tasks: readonly FastSubresourceTask[],
	fetcher: (task: FastSubresourceTask, signal: AbortSignal) => Promise<T>,
	options: {
		maxWorkers?: number;
		perAssetTimeoutMs?: number;
		totalDeadlineMs?: number;
	} | null = {},
): Promise<FastSubresourceFetchResult<T>> {
	const opts = options ?? {};
	const startedAt = Date.now();
	const rawMaxWorkers = opts.maxWorkers ?? DEFAULT_SUBRESOURCE_MAX_WORKERS;
	const maxWorkers = Math.max(
		1,
		Math.min(
			32,
			Number.isFinite(rawMaxWorkers)
				? rawMaxWorkers
				: DEFAULT_SUBRESOURCE_MAX_WORKERS,
		),
	);
	const rawPerAssetTimeoutMs = opts.perAssetTimeoutMs ?? 400;
	const perAssetTimeoutMs = Math.max(
		10,
		Number.isFinite(rawPerAssetTimeoutMs) ? rawPerAssetTimeoutMs : 400,
	);
	const rawTotalDeadlineMs = opts.totalDeadlineMs ?? 1200;
	const totalDeadlineMs = Math.max(
		perAssetTimeoutMs,
		Number.isFinite(rawTotalDeadlineMs) ? rawTotalDeadlineMs : 1200,
	);
	const deadlineAt = startedAt + totalDeadlineMs;

	// Priority sort: CSS (0) -> FONT (1) -> JS (2) -> ICON/other (3), preserving order within tier.
	const defaultPriority = (entryType: number): number => {
		if (entryType === PB_ENTRY_TYPE.CSS) return 0;
		if (entryType === PB_ENTRY_TYPE.FONT) return 1;
		if (entryType === PB_ENTRY_TYPE.JS) return 2;
		return 3;
	};
	let queue: FastSubresourceTask[];
	const b0: FastSubresourceTask[] = [];
	const b1: FastSubresourceTask[] = [];
	const b2: FastSubresourceTask[] = [];
	const b3: FastSubresourceTask[] = [];
	let fallback = false;
	for (let i = 0; i < tasks.length; i++) {
		const task = tasks[i];
		const prio = task.priority ?? defaultPriority(task.entryType);
		if (prio === 0) b0.push(task);
		else if (prio === 1) b1.push(task);
		else if (prio === 2) b2.push(task);
		else if (prio === 3) b3.push(task);
		else {
			fallback = true;
			break;
		}
	}
	if (fallback) {
		queue = tasks
			.slice()
			.sort(
				(a, b) =>
					(a.priority ?? defaultPriority(a.entryType)) -
					(b.priority ?? defaultPriority(b.entryType)),
			);
	} else {
		queue = new Array(b0.length + b1.length + b2.length + b3.length);
		let k = 0;
		for (let i = 0; i < b0.length; i++) queue[k++] = b0[i];
		for (let i = 0; i < b1.length; i++) queue[k++] = b1[i];
		for (let i = 0; i < b2.length; i++) queue[k++] = b2[i];
		for (let i = 0; i < b3.length; i++) queue[k++] = b3[i];
	}

	const completed: Array<{
		task: FastSubresourceTask;
		value: T;
		elapsedMs: number;
	}> = [];
	const deferredLazy: Array<{
		task: FastSubresourceTask;
		reason: 'timeout' | 'error';
	}> = [];

	let cursor = 0;
	const workerCount = Math.min(maxWorkers, queue.length);

	const runWorker = async (): Promise<void> => {
		for (;;) {
			const idx = cursor++;
			if (idx >= queue.length) return;
			const task = queue[idx];
			const remainingTotal = deadlineAt - Date.now();
			if (remainingTotal <= 0) {
				deferredLazy.push({ task, reason: 'timeout' });
				continue;
			}
			const timeoutMs = Math.min(0x7fffffff, perAssetTimeoutMs, remainingTotal);
			const ctrl = new AbortController();
			const taskStart = Date.now();
			let timedOut = false;
			let timer: ReturnType<typeof setTimeout> | null = null;

			try {
				const fetchCall = fetcher(task, ctrl.signal);
				const clearTimer = () => {
					if (timer !== null) {
						clearTimeout(timer);
						timer = null;
					}
				};
				fetchCall.then(clearTimer, clearTimer);
				const value = await Promise.race([
					fetchCall,
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => {
							timedOut = true;
							try {
								ctrl.abort();
							} catch {
								// Ignore abort listener error so timeout rejection still settles.
							}
							reject(new Error('subresource timeout'));
						}, timeoutMs);
					}),
				]);
				clearTimer();
				completed.push({
					task,
					value,
					elapsedMs: Math.max(0, Date.now() - taskStart),
				});
			} catch {
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
				if (timer !== null) clearTimeout(timer);
				deferredLazy.push({
					task,
					reason: timedOut ? 'timeout' : 'error',
				});
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
	return {
		completed,
		deferredLazy,
		elapsedMs: Math.max(0, Date.now() - startedAt),
	};
}

export { computeSsrScriptKey };
