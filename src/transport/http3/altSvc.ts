// What Chrome keeps in HttpServerProperties for HTTP/3: the alternative
// services each origin advertised (Alt-Svc, RFC 7838, or an HTTPS DNS
// record), until their max-age, and the ones that failed, which are left
// alone for 5 minutes, doubling on each consecutive failure up to 2 days
// (net/http/broken_alternative_services.cc).

/** one advertised HTTP/3 endpoint for an origin */
export interface AltService {
	/** the host QUIC connects to; always the origin's own (see parseAltSvc) */
	host: string;
	port: number;
	/** ms since the epoch after which the entry is stale */
	expires: number;
	/** where it was learned */
	source: 'alt-svc' | 'dns' | 'force';
}

/** `clear`, or the h3 alternatives of one Alt-Svc field value */
export type AltSvcValue = 'clear' | { port: number; maxAge: number }[];

const DEFAULT_MAX_AGE_S = 24 * 60 * 60;
const BROKEN_BASE_MS = 5 * 60 * 1000;
const BROKEN_MAX_MS = 2 * 24 * 60 * 60 * 1000;

function unescapeBackslash(s: string): string {
	let i = s.indexOf('\\');
	if (i === -1) return s;
	let out = '';
	let last = 0;
	const len = s.length;
	while (i !== -1 && i + 1 < len) {
		const next = s.charCodeAt(i + 1);
		if (next === 10 || next === 13 || next === 0x2028 || next === 0x2029) {
			i = s.indexOf('\\', i + 1);
			continue;
		}
		out += s.slice(last, i) + s[i + 1];
		last = i + 2;
		i = s.indexOf('\\', last);
	}
	return last === 0 ? s : out + s.slice(last);
}

function isDigits1to5(s: string): boolean {
	const len = s.length;
	if (len === 0 || len > 5) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function stripBrackets(s: string): string {
	let start = 0;
	let end = s.length;
	if (end > 0 && s.charCodeAt(0) === 91) start = 1;
	if (end > start && s.charCodeAt(end - 1) === 93) end--;
	return start === 0 && end === s.length ? s : s.slice(start, end);
}

const WS_CHAR_RE = /\s/;
function isWsAt(s: string, i: number): boolean {
	const c = s.charCodeAt(i);
	return c === 32 || (c >= 9 && c <= 13) || (c >= 127 && WS_CHAR_RE.test(s[i]));
}

function isAllDigits(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function findOutsideQuotes(
	value: string,
	sepCode: number,
	start: number,
	end: number,
): number {
	let quoted = false;
	for (let i = start; i < end; i++) {
		const c = value.charCodeAt(i);
		if (c === 92 && quoted && i + 1 < end) {
			i++;
			continue;
		}
		if (c === 34) quoted = !quoted;
		else if (c === sepCode && !quoted) return i;
	}
	return end;
}

function unquoteRange(s: string, a: number, b: number): string {
	while (a < b && isWsAt(s, a)) a++;
	while (b > a && isWsAt(s, b - 1)) b--;
	if (b - a >= 2 && s.charCodeAt(a) === 34 && s.charCodeAt(b - 1) === 34) {
		return unescapeBackslash(s.slice(a + 1, b - 1));
	}
	return s.slice(a, b);
}

/**
 * The HTTP/3 alternatives an Alt-Svc field value names for `originHost`.
 * Only `h3` counts (Chrome dropped the drafts, `h3-29` and the like), and
 * only an alternative on the origin's own host: an alt-authority naming
 * another host would send the origin's requests to a server the page never
 * named, so it is ignored, as is anything malformed. `null` when the value
 * names nothing usable.
 */
export function parseAltSvc(
	value: string,
	originHost: string,
): AltSvcValue | null {
	const vLen = value.length;
	let ta = 0;
	let tb = vLen;
	while (ta < tb && isWsAt(value, ta)) ta++;
	while (tb > ta && isWsAt(value, tb - 1)) tb--;
	if (
		tb - ta === 5 &&
		(value.charCodeAt(ta) | 32) === 99 &&
		(value.charCodeAt(ta + 1) | 32) === 108 &&
		(value.charCodeAt(ta + 2) | 32) === 101 &&
		(value.charCodeAt(ta + 3) | 32) === 97 &&
		(value.charCodeAt(ta + 4) | 32) === 114
	) {
		return 'clear';
	}
	if (value.indexOf('h3') === -1 && value.indexOf('%') === -1) return null;
	let originHostNorm: string | null = null;
	const found: { port: number; maxAge: number }[] = [];
	let altStart = ta;
	while (altStart < tb) {
		const altEnd = findOutsideQuotes(value, 44, altStart, tb);
		const firstEnd = findOutsideQuotes(value, 59, altStart, altEnd);
		const eq = value.indexOf('=', altStart);
		if (eq !== -1 && eq < firstEnd) {
			let pa = altStart;
			let pb = eq;
			while (pa < pb && isWsAt(value, pa)) pa++;
			while (pb > pa && isWsAt(value, pb - 1)) pb--;
			let isH3 =
				pb - pa === 2 &&
				value.charCodeAt(pa) === 104 &&
				value.charCodeAt(pa + 1) === 51;
			if (!isH3) {
				const rawProto = value.slice(pa, pb);
				if (rawProto.indexOf('%') !== -1) {
					try {
						isH3 = decodeURIComponent(rawProto) === 'h3';
					} catch {
						altStart = altEnd + 1;
						continue;
					}
				}
			}
			if (isH3) {
				const authority = unquoteRange(value, eq + 1, firstEnd);
				const colon = authority.lastIndexOf(':');
				if (colon >= 0) {
					const portStr = authority.slice(colon + 1);
					if (isDigits1to5(portStr)) {
						const port = Number(portStr);
						if (port >= 1 && port <= 65535) {
							let hostOk = true;
							if (colon > 0) {
								const host = stripBrackets(authority.slice(0, colon));
								if (host) {
									if (originHostNorm === null) {
										originHostNorm = stripBrackets(originHost).toLowerCase();
									}
									hostOk =
										host === originHostNorm ||
										(host.length === originHostNorm.length &&
											host.toLowerCase() === originHostNorm);
								}
							}
							if (hostOk) {
								let maxAge = DEFAULT_MAX_AGE_S;
								let pStart = firstEnd + 1;
								while (pStart < altEnd) {
									const pEnd = findOutsideQuotes(value, 59, pStart, altEnd);
									const peq = value.indexOf('=', pStart);
									if (peq !== -1 && peq < pEnd) {
										let ka = pStart;
										let kb = peq;
										while (ka < kb && isWsAt(value, ka)) ka++;
										while (kb > ka && isWsAt(value, kb - 1)) kb--;
										if (
											kb - ka === 2 &&
											(value.charCodeAt(ka) | 32) === 109 &&
											(value.charCodeAt(ka + 1) | 32) === 97
										) {
											const rawMa = unquoteRange(value, peq + 1, pEnd);
											if (isAllDigits(rawMa)) {
												const ma = Number(rawMa);
												if (Number.isFinite(ma)) maxAge = ma;
											}
										}
									}
									pStart = pEnd + 1;
								}
								found.push({ port, maxAge });
							}
						}
					}
				}
			}
		}
		altStart = altEnd + 1;
	}
	return found.length ? found : null;
}

interface Broken {
	until: number;
	/** consecutive failures, for the backoff */
	count: number;
	/** the wisp relay refused the UDP stream; QUIC itself was never tried */
	refused: boolean;
}

/** per-origin alternative services and the broken ones, keyed by `URL.origin` */
export class AltSvcCache {
	#entries = new Map<string, AltService>();
	#broken = new Map<string, Broken>();
	#now: () => number;
	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** the usable HTTP/3 alternative for `origin`, if any */
	lookup(origin: string): AltService | null {
		const entry = this.#entries.get(origin);
		if (!entry) return null;
		const now = this.#now();
		if (entry.expires <= now) {
			this.#entries.delete(origin);
			return null;
		}
		const broken = this.#broken.get(origin);
		if (broken && broken.until > now) return null;
		return entry;
	}

	/** whether `origin` has an entry at all (fresh or broken), so DNS is not asked again */
	known(origin: string): boolean {
		const entry = this.#entries.get(origin);
		if (!entry) return false;
		if (entry.expires <= this.#now()) {
			this.#entries.delete(origin);
			return false;
		}
		return true;
	}

	/**
	 * A response's Alt-Svc for `origin` replaces what the origin advertised
	 * before; `clear` forgets it. A response without the field changes
	 * nothing.
	 */
	learn(origin: string, hostname: string, values: string[]): void {
		if (!values.length) return;
		let joined = values[0];
		for (let i = 1; i < values.length; i++) joined += ', ' + values[i];
		const parsed = parseAltSvc(joined, hostname);
		if (parsed === 'clear') {
			this.#entries.delete(origin);
			return;
		}
		if (!parsed) {
			// an origin that stopped advertising h3 (only other protocols now)
			if (this.#entries.get(origin)?.source === 'alt-svc')
				this.#entries.delete(origin);
			return;
		}
		// the first h3 alternative is the preferred one (RFC 7838 section 3)
		const best = parsed[0];
		this.#entries.set(origin, {
			host: hostname,
			port: best.port,
			expires: this.#now() + best.maxAge * 1000,
			source: 'alt-svc',
		});
	}

	/** an entry from somewhere other than Alt-Svc (an HTTPS record, `force`); never replaces one the server sent */
	add(origin: string, entry: AltService): void {
		const current = this.#entries.get(origin);
		if (
			current &&
			current.source === 'alt-svc' &&
			current.expires > entry.expires
		)
			return;
		this.#entries.set(origin, entry);
	}

	/**
	 * QUIC to `origin` failed: leave it alone for a while, longer each time.
	 * `refused` when the wisp relay closed the UDP stream before anything
	 * came back on it, which says what that relay does, not what the origin
	 * does (forgetRefused).
	 */
	markBroken(origin: string, refused = false): number {
		const previous = this.#broken.get(origin);
		const count = (previous?.count ?? 0) + 1;
		const delay = Math.min(BROKEN_BASE_MS * 2 ** (count - 1), BROKEN_MAX_MS);
		this.#broken.set(origin, { until: this.#now() + delay, count, refused });
		return delay;
	}

	/** a new wisp connection may reach another relay: what the old one refused is tried again */
	forgetRefused(): void {
		for (const [origin, broken] of this.#broken)
			if (broken.refused) this.#broken.delete(origin);
	}

	/** QUIC to `origin` worked: the backoff starts over */
	confirm(origin: string): void {
		this.#broken.delete(origin);
	}

	/** a snapshot for `Http3Transport.info()` */
	entries(): {
		origin: string;
		entry: AltService;
		brokenUntil: number | null;
		refused: boolean;
	}[] {
		const out: {
			origin: string;
			entry: AltService;
			brokenUntil: number | null;
			refused: boolean;
		}[] = [];
		for (const [origin, entry] of this.#entries) {
			const broken = this.#broken.get(origin);
			out.push({
				origin,
				entry,
				brokenUntil: broken?.until ?? null,
				refused: broken?.refused ?? false,
			});
		}
		return out;
	}
}
