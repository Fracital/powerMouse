// What a matched rule does to a request, as Chrome does it:
// ruleset_matcher_base.cc (GetTransformedURL, GetModifiedQuery, the upgrade
// and redirect checks), regex_rules_matcher.cc (regexSubstitution) and
// web_request_api_helpers.cc (ModifyRequestHeadersForAction,
// ModifyResponseHeadersForAction and the conflicts between them).

import { requestAppendDelimiter } from './indexRule';
import type { IndexedHeader, IndexedTransform } from './indexRule';
import type { DnrAction } from './types';

/** GetModifiedQuery: null when the query is left as it is */
export function modifiedQuery(
	query: string,
	transform: IndexedTransform,
): string | null {
	const remove = transform.removeParams;
	const add = transform.addOrReplaceParams;
	if (!remove?.length && !add?.length) return null;
	let pending = add?.length ? add : null;
	let pendingCopied = false;
	let out = '';
	let hasOut = false;
	let changed = false;
	let sawNoEq = false;
	const flushPrefix = (prefixEnd: number) => {
		if (prefixEnd < 0) return;
		if (!sawNoEq) {
			out = query.slice(0, prefixEnd);
			hasOut = true;
			return;
		}
		for (let p = 0; p <= prefixEnd;) {
			let pEnd = query.indexOf('&', p);
			if (pEnd < 0 || pEnd > prefixEnd) pEnd = prefixEnd;
			const pEq = query.indexOf('=', p);
			if (hasOut) out += '&';
			out +=
				pEq < 0 || pEq > pEnd
					? query.slice(p, pEnd) + '='
					: query.slice(p, pEnd);
			hasOut = true;
			p = pEnd + 1;
		}
	};
	const qLen = query.length;
	// net::QueryIterator over url::ExtractQueryKeyValue: `&` separates, the
	// first `=` ends the key, an empty piece is an empty key
	for (let at = 0; at < qLen;) {
		let end = query.indexOf('&', at);
		if (end < 0) end = qLen;
		let equals = query.indexOf('=', at);
		if (equals < 0 || equals > end) equals = -1;
		const key = equals < 0 ? query.slice(at, end) : query.slice(at, equals);
		if (remove && binaryHas(remove, key)) {
			if (!changed) {
				flushPrefix(at - 1);
				changed = true;
			}
			at = end + 1;
			continue;
		}
		let replace = -1;
		if (pending?.length) {
			for (let i = 0; i < pending.length; i++) {
				if (pending[i].key === key) {
					replace = i;
					break;
				}
			}
		}
		if (replace < 0) {
			if (!changed) {
				if (equals < 0) sawNoEq = true;
			} else {
				if (hasOut) out += '&';
				out += equals < 0 ? key + '=' : query.slice(at, end);
				hasOut = true;
			}
		} else {
			if (!changed) {
				flushPrefix(at - 1);
				changed = true;
			}
			if (!pendingCopied) {
				pending = pending!.slice();
				pendingCopied = true;
			}
			if (hasOut) out += '&';
			out += key + '=' + pending![replace].value;
			hasOut = true;
			pending!.splice(replace, 1);
		}
		at = end + 1;
	}
	if (pending) {
		for (let i = 0; i < pending.length; i++) {
			const pair = pending[i];
			if (!pair.replaceOnly) {
				if (!changed) {
					flushPrefix(
						qLen > 0 && query.charCodeAt(qLen - 1) === 38
							? qLen - 1
							: qLen - (qLen === 0 ? 1 : 0),
					);
					changed = true;
				}
				if (hasOut) out += '&';
				out += pair.key + '=' + pair.value;
				hasOut = true;
			}
		}
	}
	return changed ? out : null;
}

function binaryHas(sorted: string[], key: string): boolean {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (sorted[middle] < key) low = middle + 1;
		else high = middle;
	}
	return low < sorted.length && sorted[low] === key;
}

/**
 * GetTransformedURL: GURL::ReplaceComponents, as a URL put back together
 * from its parts and parsed again (a scheme can change across the special
 * and the others, which WHATWG's setters refuse and GURL allows). Null for
 * an invalid result
 */
function protocolName(protocol: string): string {
	switch (protocol) {
		case 'https:':
			return 'https';
		case 'http:':
			return 'http';
		case 'ws:':
			return 'ws';
		case 'wss:':
			return 'wss';
		case 'data:':
			return 'data';
		case 'blob:':
			return 'blob';
		case 'about:':
			return 'about';
		case 'file:':
			return 'file';
		default:
			return protocol.slice(0, -1);
	}
}

export function transformUrl(
	url: URL,
	transform: IndexedTransform,
): string | null {
	const scheme = transform.scheme ?? protocolName(url.protocol);
	const username = transform.username ?? url.username;
	const password = transform.password ?? url.password;
	const rawHost = transform.host ?? url.hostname;
	const host =
		rawHost.includes(':') && !rawHost.startsWith('[')
			? `[${rawHost}]`
			: rawHost;
	const port = transform.clearPort ? '' : (transform.port ?? url.port);
	let path = transform.clearPath ? '' : (transform.path ?? url.pathname);
	if (path && path[0] !== '/') path = `/${path}`;
	// a replaced component is canonicalized as that component (GURL's
	// ReplaceComponents), never reparsed as a URL: what would end it is escaped
	if (transform.path !== undefined && !transform.clearPath) {
		const pLen = path.length;
		let out = '';
		let last = 0;
		for (let i = 0; i < pLen; i++) {
			const c = path.charCodeAt(i);
			if (c === 32 || c === 63 || c === 35) {
				out +=
					path.slice(last, i) + (c === 32 ? '%20' : c === 63 ? '%3F' : '%23');
				last = i + 1;
			}
		}
		if (last !== 0) path = out + path.slice(last);
	}
	let query: string | null;
	if (transform.clearQuery) query = null;
	else if (transform.query !== undefined) {
		const q = transform.query;
		let hash = q.indexOf('#');
		if (hash === -1) {
			query = q;
		} else {
			let out = '';
			let last = 0;
			while (hash !== -1) {
				out += q.slice(last, hash) + '%23';
				last = hash + 1;
				hash = q.indexOf('#', last);
			}
			query = out + q.slice(last);
		}
	} else {
		// the URL's own query: "?" alone is an empty one, kept as it is
		const own = url.search
			? url.search.slice(1)
			: url.href.charCodeAt(url.href.length - url.hash.length - 1) === 63
				? ''
				: null;
		const modified = modifiedQuery(own ?? '', transform);
		query = modified === null ? own : modified === '' ? null : modified;
	}
	let fragment: string | null;
	if (transform.clearFragment) fragment = null;
	else if (transform.fragment !== undefined) fragment = transform.fragment;
	else fragment = url.hash ? url.hash.slice(1) : null;
	const userinfo =
		username || password ? `${username}${password ? `:${password}` : ''}@` : '';
	const text = `${scheme}://${userinfo}${host}${port ? `:${port}` : ''}${path}${
		query !== null ? `?${query}` : ''
	}${fragment !== null ? `#${fragment}` : ''}`;
	try {
		return new URL(text).href;
	} catch {
		return null;
	}
}

/** GetUpgradedUrl: http and ftp go to https, the rest of the URL kept */
export function upgradeUrl(url: URL): string | null {
	if (url.protocol !== 'http:' && url.protocol !== 'ftp:') return null;
	const upgraded = `https:${url.href.slice(url.protocol.length)}`;
	// Canonical http URLs already strip :80; only :443 changes on upgrade to https.
	if (url.protocol === 'http:' && url.port !== '443') return upgraded;
	try {
		return new URL(upgraded).href;
	} catch {
		return null;
	}
}

/** a header list the request goes out with, in the order it has */
export interface HeaderList {
	get(name: string): string | null;
	has(name: string): boolean;
	set(name: string, value: string): void;
	delete(name: string): void;
}

/** a response's header lines, as net::HttpResponseHeaders keeps them (repeats and order) */
export type HeaderLines = [name: string, value: string][];

/** the first DNR operation on each header, for webRequest's conflicts with it (dnr_header_actions) */
export type HeaderOps = Map<
	string,
	{ operation: IndexedHeader['operation']; extensionId: string }[]
>;

function conflicts(
	first: { operation: IndexedHeader['operation']; extensionId: string },
	next: IndexedHeader,
	extensionId: string,
) {
	switch (first.operation) {
		case 'append':
			return next.operation !== 'append';
		case 'set':
			return first.extensionId !== extensionId || next.operation !== 'append';
		default:
			return true;
	}
}

export interface RequestHeaderResult {
	/** the actions that changed something, which count as matched */
	applied: DnrAction[];
	ops: HeaderOps;
	removed: Set<string>;
	set: Set<string>;
}

/** MergeOnBeforeSendHeadersResponses's DNR part: actions in their order, highest first */
export function applyRequestHeaders(
	headers: HeaderList,
	actions: DnrAction[],
): RequestHeaderResult {
	const ops: HeaderOps = new Map();
	const removed = new Set<string>();
	const set = new Set<string>();
	const applied: DnrAction[] = [];
	for (const action of actions) {
		if (!action.requestHeaders) continue;
		let modified = false;
		for (const info of action.requestHeaders as IndexedHeader[]) {
			const header = info.header;
			const existing = ops.get(header);
			if (existing && conflicts(existing[0], info, action.extensionId))
				continue;
			const entry = {
				operation: info.operation,
				extensionId: action.extensionId,
			};
			if (existing) existing.push(entry);
			else ops.set(header, [entry]);
			if (info.operation === 'remove') {
				if (headers.has(header)) {
					headers.delete(header);
					removed.add(header);
					modified = true;
				}
				continue;
			}
			const current = headers.get(header);
			const value =
				current !== null && info.operation === 'append'
					? `${current}${requestAppendDelimiter(header)}${info.value}`
					: info.value!;
			headers.set(header, value);
			set.add(header);
			modified = true;
		}
		if (modified) applied.push(action);
	}
	return { applied, ops, removed, set };
}

export interface ResponseHeaderResult {
	applied: DnrAction[];
	ops: HeaderOps;
	/** null when no header changed */
	lines: HeaderLines | null;
}

/** MergeOnHeadersReceivedResponses's DNR part, on the response's header lines */
export function applyResponseHeaders(
	original: HeaderLines,
	actions: DnrAction[],
	hidden?: (header: string) => boolean,
): ResponseHeaderResult {
	const ops: HeaderOps = new Map();
	const applied: DnrAction[] = [];
	let lines: HeaderLines | null = null;
	const removeHeader = (header: string): boolean => {
		const src = lines ?? original;
		const headerLen = header.length;
		const header0 = headerLen > 0 ? header.charCodeAt(0) | 32 : -1;
		let first = -1;
		for (let i = 0; i < src.length; i++) {
			const name = src[i][0];
			if (
				name.length === headerLen &&
				(name === header ||
					((name.charCodeAt(0) | 32) === header0 &&
						name.toLowerCase() === header))
			) {
				first = i;
				break;
			}
		}
		if (first < 0) return false;
		const dst = lines ?? (lines = original.slice());
		let write = first;
		for (let i = first + 1; i < dst.length; i++) {
			const name = dst[i][0];
			if (
				name.length !== headerLen ||
				(name !== header &&
					((name.charCodeAt(0) | 32) !== header0 ||
						name.toLowerCase() !== header))
			) {
				dst[write++] = dst[i];
			}
		}
		dst.length = write;
		return true;
	};
	for (const action of actions) {
		if (!action.responseHeaders) continue;
		let modified = false;
		for (const info of action.responseHeaders as IndexedHeader[]) {
			const header = info.header;
			if (hidden?.(header)) continue;
			const existing = ops.get(header);
			if (existing && conflicts(existing[0], info, action.extensionId))
				continue;
			const entry = {
				operation: info.operation,
				extensionId: action.extensionId,
			};
			if (existing) existing.push(entry);
			else ops.set(header, [entry]);
			if (info.operation === 'remove') {
				if (removeHeader(header)) modified = true;
			} else {
				if (info.operation === 'set') removeHeader(header);
				(lines ??= original.slice()).push([header, info.value!]);
				modified = true;
			}
		}
		if (modified) applied.push(action);
	}
	return { applied, ops, lines };
}
