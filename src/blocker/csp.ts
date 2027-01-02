// The `$csp=` directives a list adds to a document, as the proxy can carry
// them. The browser applies a policy to the proxy's URLs, where every
// proxied origin is one origin: a directive that names hosts (`script-src
// example.com`) would be judged against routed URLs and block everything, or
// nothing, so only directives whose every source is a keyword, a scheme, a
// nonce, a hash or a wildcard are kept (`worker-src 'none'`, `img-src
// 'none'`, the common shapes in the lists); the rest are dropped.
//
// The proxy runs inside the document it would restrict. Its shell is an
// inline script that loads the inject bundle from the proxy origin, every
// rewritten inline script is inline too, and the inject evaluates its
// rewriter library and the host's hooks from text, so a directive that
// governs scripts is kept only when it still allows all of that
// (`'unsafe-inline'` and `'unsafe-eval'` with no nonce or hash beside them,
// and `*` or `'self'`); the inject's own requests go to the proxy origin, so
// `connect-src` must reach it; and `sandbox` is never carried (a sandboxed
// document has an opaque origin, which no service worker controls). A
// list's policy against workers, frames or images holds; one that would
// stop the page's inline scripts cannot be told apart from one that stops
// the proxy, and is dropped.

const KEYWORD =
	/^'(none|self|unsafe-inline|unsafe-eval|wasm-unsafe-eval|unsafe-hashes|strict-dynamic|report-sample|inline-speculation-rules|nonce-[^']+|sha(256|384|512)-[^']+)'$/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:$/i;
const WS = /\s+/;

function isAllowedSource(s: string): boolean {
	switch (s) {
		case '*':
		case "'none'":
		case "'self'":
		case "'unsafe-inline'":
		case "'unsafe-eval'":
		case "'wasm-unsafe-eval'":
		case "'unsafe-hashes'":
		case "'strict-dynamic'":
		case "'report-sample'":
		case "'inline-speculation-rules'":
		case 'data:':
		case 'blob:':
		case 'https:':
		case 'http:':
		case 'wss:':
		case 'ws:':
		case 'mediastream:':
		case 'filesystem:':
			return true;
	}
	const len = s.length;
	if (len === 0) return false;
	if (s.charCodeAt(0) === 39) return KEYWORD.test(s);
	if (s.charCodeAt(len - 1) === 58) return SCHEME.test(s);
	return false;
}
/** directives whose values are not source lists */
function isPlainDirective(name: string): boolean {
	return (
		name === 'upgrade-insecure-requests' ||
		name === 'block-all-mixed-content' ||
		name === 'require-trusted-types-for' ||
		name === 'trusted-types'
	);
}
/** directives the proxy itself relies on, or that would refuse its frame or its worker */
function isRefusedDirective(name: string): boolean {
	return (
		name === 'frame-ancestors' ||
		name === 'report-uri' ||
		name === 'report-to' ||
		name === 'sandbox'
	);
}
/** the inject's own requests (the sync bridge, its questions to the worker) go to the proxy origin */
function isConnectDirective(name: string): boolean {
	return name === 'default-src' || name === 'connect-src';
}
const isSelf = (s: string): boolean =>
	s.length === 6 &&
	s.charCodeAt(0) === 39 &&
	s.charCodeAt(5) === 39 &&
	(s.charCodeAt(1) | 32) === 115 &&
	(s.charCodeAt(2) | 32) === 101 &&
	(s.charCodeAt(3) | 32) === 108 &&
	(s.charCodeAt(4) | 32) === 102;

const isNone = (s: string): boolean =>
	s.length === 6 &&
	s.charCodeAt(0) === 39 &&
	s.charCodeAt(5) === 39 &&
	(s.charCodeAt(1) | 32) === 110 &&
	(s.charCodeAt(2) | 32) === 111 &&
	(s.charCodeAt(3) | 32) === 110 &&
	(s.charCodeAt(4) | 32) === 101;

const splitSpaces = (s: string, first: number): string[] => {
	const out: string[] = [s.slice(0, first)];
	let start = first + 1;
	for (;;) {
		const next = s.indexOf(' ', start);
		if (next === -1) {
			out.push(s.slice(start));
			return out;
		}
		out.push(s.slice(start, next));
		start = next + 1;
	}
};

function reachesSelf(parts: string[]): boolean {
	for (let i = 1; i < parts.length; i++) {
		const s = parts[i];
		if (s === '*' || s === "'self'" || isSelf(s)) return true;
	}
	return false;
}
/** directives that decide whether the shell and the inject bundle run */
function isScriptDirective(name: string): boolean {
	return (
		name === 'default-src' ||
		name === 'script-src' ||
		name === 'script-src-elem' ||
		name === 'script-src-attr'
	);
}
/** sources that turn `'unsafe-inline'` off */
const STRICT = /^'(nonce-|sha(256|384|512)-|strict-dynamic')/i;

/** whether a script directive's sources still let the proxy's shell and bundle run */
function shellRuns(parts: string[]): boolean {
	let hasInline = false;
	let hasEval = false;
	let hasSelf = false;
	for (let i = 1; i < parts.length; i++) {
		const s = parts[i];
		if (s.charCodeAt(0) === 39) {
			if (s === "'unsafe-inline'") hasInline = true;
			else if (s === "'unsafe-eval'") hasEval = true;
			else if (s === "'self'") hasSelf = true;
			else {
				const c1 = s.charCodeAt(1) | 32;
				if ((c1 === 110 || c1 === 115) && s.length >= 8 && STRICT.test(s))
					return false;
				const lower = s.toLowerCase();
				if (lower === "'unsafe-inline'") hasInline = true;
				else if (lower === "'unsafe-eval'") hasEval = true;
				else if (lower === "'self'") hasSelf = true;
			}
		} else if (s === '*') {
			hasSelf = true;
		}
	}
	return hasInline && hasEval && hasSelf;
}

const CARRIED_CSP_CACHE_MAX = 64;
const carriedCspCache = new Map<string, string | null>();

function isSingleSpaced(trimmed: string): boolean {
	return trimmed.indexOf('  ') === -1 && !/[\t\n\r\f\v]/.test(trimmed);
}

function joinSpaces(parts: string[]): string {
	const len = parts.length;
	if (len === 0) return '';
	let out = parts[0]!;
	for (let i = 1; i < len; i++) out += ' ' + parts[i]!;
	return out;
}

function formatNormalizedDirective(
	trimmed: string,
	parts: string[],
	singleSpaced: boolean,
): string {
	return singleSpaced ? trimmed : joinSpaces(parts);
}

/** `directives` (the crate's comma-joined policies) reduced to what the proxy can apply, or null */
export function carriedCsp(directives: string): string | null {
	const cached = carriedCspCache.get(directives);
	if (cached !== undefined) return cached;

	let kept = '';
	let pStart = 0;
	const dLen = directives.length;
	while (pStart <= dLen) {
		let pEnd = directives.indexOf(',', pStart);
		if (pEnd === -1) pEnd = dLen;
		let safe = '';
		let sStart = pStart;
		while (sStart <= pEnd) {
			let sEnd = directives.indexOf(';', sStart);
			if (sEnd === -1 || sEnd > pEnd) sEnd = pEnd;
			let ts = sStart;
			let te = sEnd;
			sStart = sEnd + 1;
			while (ts < te && directives.charCodeAt(ts) <= 32) ts++;
			while (te > ts && directives.charCodeAt(te - 1) <= 32) te--;
			if (ts >= te) continue;
			const trimmed = directives.slice(ts, te);
			const singleSpaced = isSingleSpaced(trimmed);
			let parts: string[];
			let name: string;
			if (singleSpaced) {
				const sp = trimmed.indexOf(' ');
				name = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
				if (isRefusedDirective(name)) continue;
				if (isPlainDirective(name)) {
					safe = safe ? `${safe}; ${trimmed}` : trimmed;
					continue;
				}
				parts = sp === -1 ? [trimmed] : splitSpaces(trimmed, sp);
			} else {
				parts = trimmed.split(WS);
				name = parts[0].toLowerCase();
				if (isRefusedDirective(name)) continue;
				if (isPlainDirective(name)) {
					const formatted = joinSpaces(parts);
					safe = safe ? `${safe}; ${formatted}` : formatted;
					continue;
				}
			}
			let valid = true;
			for (let i = 1; i < parts.length; i++) {
				if (!isAllowedSource(parts[i])) {
					valid = false;
					break;
				}
			}
			if (
				valid &&
				(!isScriptDirective(name) || shellRuns(parts)) &&
				(!isConnectDirective(name) || reachesSelf(parts))
			) {
				const formatted = formatNormalizedDirective(
					trimmed,
					parts,
					singleSpaced,
				);
				safe = safe ? `${safe}; ${formatted}` : formatted;
			}
		}
		if (safe) kept = kept ? `${kept}, ${safe}` : safe;
		pStart = pEnd + 1;
	}
	const result = kept || null;
	if (carriedCspCache.size >= CARRIED_CSP_CACHE_MAX) {
		let evicted = 0;
		const batch = Math.max(1, CARRIED_CSP_CACHE_MAX >> 3);
		for (const oldest of carriedCspCache.keys()) {
			carriedCspCache.delete(oldest);
			if (++evicted >= batch) break;
		}
	}
	carriedCspCache.set(directives, result);
	return result;
}

/** rank of a directive a worker's script is judged by, in the order the browser looks for one */
function workerFallbackRank(name: string): number {
	if (name === 'worker-src') return 0;
	if (name === 'child-src') return 1;
	if (name === 'script-src') return 2;
	if (name === 'default-src') return 3;
	return 4;
}

/**
 * `policies` (carried, comma-joined) with `source` among the sources each
 * policy judges a worker by: the route of the proxy's own worker for sealed
 * copies (src/inject/dom/sealedCopies.ts), which the inject starts from that
 * URL when the document refuses one from a blob: URL. A policy that names
 * no worker directive allows it already; one whose worker sources come from
 * child-src, script-src or default-src gets a worker-src of those sources
 * and the route, so the page's own workers are judged as before. The route
 * is a full URL with its path, which matches that one script only.
 */
const WORKER_DIRECTIVE_RE = /(?:worker|child|script|default)-src/i;

export function withWorkerSource(policies: string, source: string): string {
	if (!WORKER_DIRECTIVE_RE.test(policies)) {
		if (policies.indexOf(',') === -1) return policies.trim();
		let out = '';
		let pStart = 0;
		const len = policies.length;
		while (pStart <= len) {
			let pEnd = policies.indexOf(',', pStart);
			if (pEnd === -1) pEnd = len;
			let ts = pStart;
			let te = pEnd;
			while (ts < te && policies.charCodeAt(ts) <= 32) ts++;
			while (te > ts && policies.charCodeAt(te - 1) <= 32) te--;
			const part = ts < te ? policies.slice(ts, te) : '';
			out = pStart === 0 ? part : `${out}, ${part}`;
			pStart = pEnd + 1;
		}
		return out;
	}
	let out = '';
	let pStart = 0;
	const pLen = policies.length;
	while (pStart <= pLen) {
		let pEnd = policies.indexOf(',', pStart);
		if (pEnd === -1) pEnd = pLen;
		let rest = '';
		let named: string[] | undefined;
		let bestRank = 4;
		let sStart = pStart;
		while (sStart <= pEnd) {
			let sEnd = policies.indexOf(';', sStart);
			if (sEnd === -1 || sEnd > pEnd) sEnd = pEnd;
			let ts = sStart;
			let te = sEnd;
			sStart = sEnd + 1;
			while (ts < te && policies.charCodeAt(ts) <= 32) ts++;
			while (te > ts && policies.charCodeAt(te - 1) <= 32) te--;
			if (ts >= te) continue;
			const trimmed = policies.slice(ts, te);
			const singleSpaced = isSingleSpaced(trimmed);
			if (singleSpaced) {
				const sp = trimmed.indexOf(' ');
				const name = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
				const rank = workerFallbackRank(name);
				if (rank < bestRank) {
					bestRank = rank;
					named = sp === -1 ? [trimmed] : splitSpaces(trimmed, sp);
				}
				if (name !== 'worker-src') {
					rest = rest ? `${rest}; ${trimmed}` : trimmed;
				}
				continue;
			}
			const parts = trimmed.split(WS);
			const name = parts[0].toLowerCase();
			const rank = workerFallbackRank(name);
			if (rank < bestRank) {
				bestRank = rank;
				named = parts;
			}
			if (name !== 'worker-src') {
				const formatted = joinSpaces(parts);
				rest = rest ? `${rest}; ${formatted}` : formatted;
			}
		}
		let policyOut: string;
		if (!named) {
			let ts = pStart;
			let te = pEnd;
			while (ts < te && policies.charCodeAt(ts) <= 32) ts++;
			while (te > ts && policies.charCodeAt(te - 1) <= 32) te--;
			policyOut = ts < te ? policies.slice(ts, te) : '';
		} else {
			let worker = 'worker-src';
			for (let i = 1; i < named.length; i++) {
				const value = named[i];
				if (isNone(value) || value === source) continue;
				worker += ' ' + value;
			}
			worker += ' ' + source;
			policyOut = rest ? `${rest}; ${worker}` : worker;
		}
		out = pStart === 0 ? policyOut : `${out}, ${policyOut}`;
		pStart = pEnd + 1;
	}
	return out;
}
