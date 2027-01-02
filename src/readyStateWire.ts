// Wire codec for `PB_ENTRY_TYPE.READY_STATE` (0x0d): the marker that tells a
// client which predicate fired before the edge shipped its DOM snapshot, and
// binds that snapshot and its hydration state together by digest.
//
// The digest is an integrity check against entries spliced between bundles or
// cache records. It is not authentication: the transport (TLS or wisp) is what
// authenticates the bundle.

import {
	fnv1a64UrlHash,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	type PageBundleEntry,
} from './edgeBundleWire';

export const READY_STATE_VERSION = 1;
/** Largest DOM snapshot HTML a client accepts from a ready bundle. */
export const READY_MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
/** Largest hydration state payload a client accepts from a ready bundle. */
export const READY_MAX_STATE_BYTES = 1024 * 1024;
export const READY_MAX_PAYLOAD_BYTES = 4096;
/** Tolerated browser/edge clock skew when evaluating snapshot TTL. */
export const READY_CLOCK_SKEW_MS = 20_000;

export type ReadyFiredBy = 'selector' | 'expr' | 'networkIdle' | 'load';

export interface ReadyStatePayload {
	version: 1;
	/** Name of the table rule that produced the snapshot (a label, not a URL). */
	rule: string;
	/** Every condition of the rule that held when the capture stopped. */
	firedBy: ReadyFiredBy[];
	elapsedMs: number;
	/** Number of elements in the snapshot. */
	nodeCount: number;
	/** The bundle carries a single-use secret (QR nonce, handed-off socket). */
	singleUse: boolean;
	/** Server clock when the snapshot was taken, epoch ms. */
	capturedAt: number;
	/** Lifetime the client may show the snapshot as live before a refetch. */
	ttlMs: number;
	/** Hex SHA-256 of `snapshotBytes || 0x00 || stateBytes`. */
	digest: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

export async function readyBundleDigest(
	snapshotBytes: Uint8Array,
	stateBytes: Uint8Array,
): Promise<string> {
	if (
		typeof globalThis.crypto === 'undefined' ||
		!globalThis.crypto.subtle ||
		typeof globalThis.crypto.subtle.digest !== 'function'
	) {
		throw new Error('crypto.subtle unavailable');
	}
	const joined = new Uint8Array(snapshotBytes.length + 1 + stateBytes.length);
	joined.set(snapshotBytes, 0);
	joined[snapshotBytes.length] = 0;
	joined.set(stateBytes, snapshotBytes.length + 1);
	const hash = new Uint8Array(
		await globalThis.crypto.subtle.digest('SHA-256', joined),
	);
	let hex = '';
	for (let i = 0; i < hash.length; i++) hex += HEX_LUT[hash[i]!];
	return hex;
}

export function encodeReadyStatePayload(p: ReadyStatePayload): Uint8Array {
	return encoder.encode(JSON.stringify(p));
}

function isFiredBy(f: string): boolean {
	return (
		f === 'selector' || f === 'expr' || f === 'networkIdle' || f === 'load'
	);
}

/** Throws on anything that is not a well formed, bounded marker. */
function isHex64(s: string): boolean {
	if (s.length !== 64) return false;
	for (let i = 0; i < 64; i++) {
		const c = s.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
	}
	return true;
}

export function decodeReadyStatePayload(bytes: Uint8Array): ReadyStatePayload {
	if (bytes.byteLength > READY_MAX_PAYLOAD_BYTES) {
		throw new RangeError('ready state marker too large');
	}
	const raw = JSON.parse(decoder.decode(bytes)) as Partial<ReadyStatePayload>;
	if (!raw || typeof raw !== 'object' || raw.version !== READY_STATE_VERSION) {
		throw new TypeError('unsupported ready state version');
	}
	const num = (v: unknown, max: number): number => {
		if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) {
			throw new RangeError('ready state field out of range');
		}
		return v;
	};
	if (typeof raw.digest !== 'string' || !isHex64(raw.digest)) {
		throw new TypeError('ready state digest malformed');
	}
	if (typeof raw.rule !== 'string' || raw.rule.length > 64) {
		throw new TypeError('ready state rule malformed');
	}
	const firedBy = Array.isArray(raw.firedBy) ? raw.firedBy : [];
	if (firedBy.length > 4 || !firedBy.every((f) => isFiredBy(String(f)))) {
		throw new TypeError('ready state firedBy malformed');
	}
	return {
		version: 1,
		rule: raw.rule,
		firedBy: firedBy as ReadyFiredBy[],
		elapsedMs: num(raw.elapsedMs, 600_000),
		nodeCount: num(raw.nodeCount, 10_000_000),
		singleUse: raw.singleUse === true,
		capturedAt: num(raw.capturedAt, Number.MAX_SAFE_INTEGER),
		ttlMs: num(raw.ttlMs, 24 * 3600 * 1000),
		digest: raw.digest,
	};
}

export function buildReadyStateEntry(
	finalUrl: string,
	payload: ReadyStatePayload,
): PageBundleEntry {
	return {
		entryType: PB_ENTRY_TYPE.READY_STATE,
		encoding: PB_ENCODING_RAW,
		status: 200,
		urlHash: fnv1a64UrlHash(finalUrl),
		finalUrl,
		contentType: 'application/json',
		headers: [],
		payload: encodeReadyStatePayload(payload),
	};
}

export type ReadyBundleVerdict =
	{ ok: true; meta: ReadyStatePayload } | { ok: false; reason: string };

/**
 * Client acceptance check: the marker parses, the snapshot and state are
 * within the caps, and their digest is the one the marker names. A bundle
 * that fails is dropped and the client loads the plain HTML entry instead.
 */
export async function verifyReadyBundle(
	markerBytes: Uint8Array,
	snapshotBytes: Uint8Array,
	stateBytes: Uint8Array,
	now = Date.now(),
): Promise<ReadyBundleVerdict> {
	let meta: ReadyStatePayload;
	try {
		meta = decodeReadyStatePayload(markerBytes);
	} catch (err) {
		return { ok: false, reason: `marker: ${(err as Error).message}` };
	}
	if (snapshotBytes.byteLength > READY_MAX_SNAPSHOT_BYTES) {
		return { ok: false, reason: 'snapshot too large' };
	}
	if (stateBytes.byteLength > READY_MAX_STATE_BYTES) {
		return { ok: false, reason: 'state too large' };
	}
	if (now - meta.capturedAt > meta.ttlMs + READY_CLOCK_SKEW_MS) {
		return { ok: false, reason: 'expired' };
	}
	if (
		typeof globalThis.crypto === 'undefined' ||
		!globalThis.crypto.subtle ||
		typeof globalThis.crypto.subtle.digest !== 'function'
	) {
		return { ok: false, reason: 'crypto.subtle unavailable' };
	}
	const digest = await readyBundleDigest(snapshotBytes, stateBytes);
	if (digest !== meta.digest) {
		return { ok: false, reason: 'digest mismatch' };
	}
	return { ok: true, meta };
}
