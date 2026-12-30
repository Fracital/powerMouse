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

/** split on `sep` outside double quotes */
function splitOutsideQuotes(value: string, sep: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const c = value[i];
		if (c === '\\' && quoted && i + 1 < value.length) {
			i++;
			continue;
		}
		if (c === '"') quoted = !quoted;
		else if (c === sep && !quoted) {
			parts.push(value.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(value.slice(start));
	return parts;
}

function unquote(value: string): string {
	value = value.trim();
	if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
		const inner = value.slice(1, -1);
		return unescapeBackslash(inner);
	}
	return value;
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
	if (value.trim().toLowerCase() === 'clear') return 'clear';
	const originHostNorm = stripBrackets(originHost).toLowerCase();
	const found: { port: number; maxAge: number }[] = [];
	for (const alternative of splitOutsideQuotes(value, ',')) {
		const segments = splitOutsideQuotes(alternative, ';');
		const first = segments[0];
		const eq = first.indexOf('=');
		if (eq < 0) continue;
		const rawProto = first.slice(0, eq).trim();
		let protocol = rawProto;
		if (rawProto !== 'h3' && rawProto.includes('%')) {
			try {
				protocol = decodeURIComponent(rawProto);
			} catch {
				continue;
			}
		}
		if (protocol !== 'h3') continue;
		const authority = unquote(first.slice(eq + 1));
		const colon = authority.lastIndexOf(':');
		if (colon < 0) continue;
		const host = stripBrackets(authority.slice(0, colon));
		const portStr = authority.slice(colon + 1);
		if (!isDigits1to5(portStr)) continue;
		const port = Number(portStr);
		if (port < 1 || port > 65535) continue;
		if (host && host.toLowerCase() !== originHostNorm) continue;
		let maxAge = DEFAULT_MAX_AGE_S;
		for (let j = 1; j < segments.length; j++) {
			const param = segments[j];
			const at = param.indexOf('=');
			if (at < 0) continue;
			if (param.slice(0, at).trim().toLowerCase() !== 'ma') continue;
			const rawMa = unquote(param.slice(at + 1));
			if (/^\d+$/.test(rawMa)) {
				const ma = Number(rawMa);
				if (Number.isFinite(ma)) maxAge = ma;
			}
		}
		found.push({ port, maxAge });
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
		const parsed = parseAltSvc(
			values.length === 1 ? values[0] : values.join(', '),
			hostname,
		);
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
