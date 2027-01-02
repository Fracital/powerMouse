import type { IDBPDatabase } from 'idb';
import { openStoreDB } from '../storeDB';
import { HSTS_DATABASE, HSTS_STORE, type JarDB } from './jarDB';

/**
 * HTTP Strict Transport Security (RFC 6797) as Chrome keeps it. The
 * browser never sees a site's Strict-Transport-Security (filterHeaders: it
 * would pin the proxy's own host), so the worker keeps it: a secure answer
 * of a host that is not an IP literal sets or renews the host (max-age, at
 * most a year as Chrome caps it, and includeSubDomains), max-age=0 forgets
 * it, and an http URL of a kept host (or of a subdomain, under
 * includeSubDomains) is fetched over https before it goes out (rewrites.ts
 * forward, and a ws: handshake as wss:, the controller's
 * #handshakeHeaders), port 80 becoming 443 as Chrome's internal redirect
 * makes it.
 *
 * Unlike Chrome's one store for the profile, each network partition
 * (src/transport/networkPartition.ts: the top-level site, and whether the
 * context is cross-site to it) keeps its own, as the connections, the TLS
 * sessions and HTTP/3's alt-svc are kept: a host's HSTS bit is a
 * cross-site identifier otherwise (one site sets it for some hosts, another
 * reads which of them load over https). No preload list is bundled: a host
 * is upgraded only after one of its own answers in that partition.
 *
 * Kept in IndexedDB beside the worker's other stores (`stompHsts`, in the
 * realm's profile); a slot of the site pool keeps it in the host origin's
 * database over the jar's port (src/server/jarDB.ts), as the permission
 * states are, so every slot's worker upgrades the same hosts.
 */

/** Chrome's ceiling on max-age (net/http/http_security_headers.cc kMaxHSTSAgeSecs): a year */
const MAX_AGE_SECONDS = 86400 * 365;
/**
 * how far a renewed expiry may move before it is written again: sites send
 * the header with every answer, and each would be a write
 */
const RENEW_MS = 3600_000;

/** a host a partition keeps */
export interface HstsHost {
	/** the network partition (networkPartitionName) */
	partition: string;
	/** the host, lowercase, without a trailing dot */
	host: string;
	/** when it expires (ms since the epoch) */
	expires: number;
	/** includeSubDomains */
	subdomains: boolean;
}

/** what a Strict-Transport-Security field says */
export interface HstsDirectives {
	/** seconds, capped at a year; 0 forgets the host */
	maxAge: number;
	includeSubDomains: boolean;
}

function unescapeBackslash(s: string): string {
	let bs = s.indexOf('\\');
	if (bs === -1) return s;
	const len = s.length;
	let out = '';
	let last = 0;
	while (bs !== -1 && bs + 1 < len) {
		const next = s.charCodeAt(bs + 1);
		if (next !== 10 && next !== 13 && next !== 0x2028 && next !== 0x2029) {
			out += s.slice(last, bs);
			last = bs + 1;
			bs = s.indexOf('\\', bs + 2);
		} else {
			bs = s.indexOf('\\', bs + 1);
		}
	}
	return last === 0 ? s : out + s.slice(last);
}
const WS_CHAR_RE = /\s/;
const isWsAt = (text: string, i: number): boolean => {
	const c = text.charCodeAt(i);
	if (c === 32 || (c >= 9 && c <= 13)) return true;
	return c >= 127 && WS_CHAR_RE.test(text[i]);
};
const TOKEN_CHAR = new Uint8Array(128);
for (const ch of "!#$%&'*+.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-") {
	TOKEN_CHAR[ch.charCodeAt(0)] = 1;
}
const isTokenRange = (text: string, a: number, b: number): boolean => {
	if (a >= b) return false;
	for (let i = a; i < b; i++) {
		const c = text.charCodeAt(i);
		if (c >= 128 || !TOKEN_CHAR[c]) return false;
	}
	return true;
};
const isDigitsRange = (text: string, a: number, b: number): boolean => {
	if (a >= b) return false;
	for (let i = a; i < b; i++) {
		const c = text.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
};
const isAsciiDigits = (value: string): boolean =>
	isDigitsRange(value, 0, value.length);
function isIpv4Dotted(host: string): boolean {
	const len = host.length;
	if (len < 7) return false;
	let dots = 0;
	let digits = 0;
	for (let i = 0; i < len; i++) {
		const c = host.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			digits++;
		} else if (c === 46) {
			if (digits === 0 || dots === 3) return false;
			dots++;
			digits = 0;
		} else {
			return false;
		}
	}
	return dots === 3 && digits > 0;
}

const MAX_HSTS_PARSE_CACHE = 128;
const hstsParseCache = new Map<string, HstsDirectives | null>();

function parseHstsUncached(value: string): HstsDirectives | null {
	let maxAge: number | null = null;
	let includeSubDomains = false;
	const len = value.length;
	let start = 0;
	while (start <= len) {
		const semi = value.indexOf(';', start);
		const end = semi === -1 ? len : semi;
		let a = start;
		let b = end;
		start = semi === -1 ? len + 1 : semi + 1;
		while (a < b && isWsAt(value, a)) a++;
		while (b > a && isWsAt(value, b - 1)) b--;
		if (a === b) continue;
		const eq = value.indexOf('=', a);
		const hasEq = eq !== -1 && eq < b;
		let nEnd = hasEq ? eq : b;
		while (nEnd > a && isWsAt(value, nEnd - 1)) nEnd--;
		if (!isTokenRange(value, a, nEnd)) return null;
		let vStart = 0;
		let vEnd = 0;
		let hasEscape = false;
		if (hasEq) {
			vStart = eq + 1;
			vEnd = b;
			while (vStart < vEnd && isWsAt(value, vStart)) vStart++;
			if (
				vEnd - vStart >= 2 &&
				value.charCodeAt(vStart) === 34 &&
				value.charCodeAt(vEnd - 1) === 34
			) {
				vStart++;
				vEnd--;
				for (let k = vStart; k < vEnd; k++) {
					const c = value.charCodeAt(k);
					if (c === 92) {
						if (k + 1 >= vEnd) return null;
						hasEscape = true;
						k++;
					} else if (c === 34) {
						return null;
					}
				}
			} else if (!isTokenRange(value, vStart, vEnd)) {
				return null;
			}
		}
		const nLen = nEnd - a;
		if (nLen === 7) {
			if (
				(value.charCodeAt(a) | 32) === 109 &&
				(value.charCodeAt(a + 1) | 32) === 97 &&
				(value.charCodeAt(a + 2) | 32) === 120 &&
				value.charCodeAt(a + 3) === 45 &&
				(value.charCodeAt(a + 4) | 32) === 97 &&
				(value.charCodeAt(a + 5) | 32) === 103 &&
				(value.charCodeAt(a + 6) | 32) === 101
			) {
				if (maxAge !== null || !hasEq) return null;
				if (!hasEscape) {
					if (vStart >= vEnd) return null;
					let parsed = 0;
					let overflow = false;
					for (let k = vStart; k < vEnd; k++) {
						const d = value.charCodeAt(k) - 48;
						if (d < 0 || d > 9) return null;
						if (!overflow) {
							parsed = parsed * 10 + d;
							if (parsed > MAX_AGE_SECONDS) {
								parsed = MAX_AGE_SECONDS;
								overflow = true;
							}
						}
					}
					maxAge = parsed;
				} else {
					const bs = value.indexOf('\\', vStart);
					const unesc =
						bs !== -1 && bs < vEnd
							? unescapeBackslash(value.slice(vStart, vEnd))
							: value.slice(vStart, vEnd);
					if (!isAsciiDigits(unesc)) return null;
					maxAge = Math.min(Number(unesc), MAX_AGE_SECONDS);
				}
			}
		} else if (nLen === 17) {
			if (
				(value.charCodeAt(a) | 32) === 105 &&
				(value.charCodeAt(a + 1) | 32) === 110 &&
				(value.charCodeAt(a + 2) | 32) === 99 &&
				(value.charCodeAt(a + 3) | 32) === 108 &&
				(value.charCodeAt(a + 4) | 32) === 117 &&
				(value.charCodeAt(a + 5) | 32) === 100 &&
				(value.charCodeAt(a + 6) | 32) === 101 &&
				(value.charCodeAt(a + 7) | 32) === 115 &&
				(value.charCodeAt(a + 8) | 32) === 117 &&
				(value.charCodeAt(a + 9) | 32) === 98 &&
				(value.charCodeAt(a + 10) | 32) === 100 &&
				(value.charCodeAt(a + 11) | 32) === 111 &&
				(value.charCodeAt(a + 12) | 32) === 109 &&
				(value.charCodeAt(a + 13) | 32) === 97 &&
				(value.charCodeAt(a + 14) | 32) === 105 &&
				(value.charCodeAt(a + 15) | 32) === 110 &&
				(value.charCodeAt(a + 16) | 32) === 115
			) {
				if (includeSubDomains || hasEq) return null;
				includeSubDomains = true;
			}
		}
	}
	return maxAge === null ? null : { maxAge, includeSubDomains };
}

/**
 * A Strict-Transport-Security field as Chrome parses it (ParseHSTSHeader):
 * `;`-separated directives, empty ones allowed, names without case, a
 * value a token or a quoted string; max-age exactly once, digits only;
 * includeSubDomains at most once and without a value; any other directive
 * ignored. Null when the field is not valid (it is then ignored whole), as
 * is a field sent twice (the two joined with a comma make no valid max-age).
 */
export function parseHsts(value: string | null): HstsDirectives | null {
	if (value === null) return null;
	const cacheable = value.length <= 128;
	if (cacheable) {
		const cached = hstsParseCache.get(value);
		if (cached !== undefined) return cached;
	}
	const result = parseHstsUncached(value);
	if (cacheable) {
		if (hstsParseCache.size >= MAX_HSTS_PARSE_CACHE) {
			let drop = Math.max(1, MAX_HSTS_PARSE_CACHE >> 3);
			for (const oldest of hstsParseCache.keys()) {
				hstsParseCache.delete(oldest);
				if (--drop === 0) break;
			}
		}
		hstsParseCache.set(value, result);
	}
	return result;
}

/** the host as entries are kept: lowercase (as URL.hostname is), no trailing dot */
const canonical = (host: string) => {
	const lower = host.toLowerCase();
	return lower.endsWith('.') ? lower.slice(0, -1) : lower;
};

/** an IP literal (URL.hostname writes every IPv4 form dotted), which Chrome keeps no HSTS for */
export const ipLiteral = (host: string) => {
	const c = host.charCodeAt(0);
	return c === 91 || (c >= 48 && c <= 57 && isIpv4Dotted(host));
};

/**
 * The https URL Chrome's HSTS makes of an http (or ws) one: the scheme
 * changed and port 80 made 443 (the default, so none); any other port is
 * kept
 */
export function hstsURL(url: URL): URL {
	if (url.protocol === 'https:' || url.protocol === 'wss:') return url;
	const secure = new URL(url.href);
	const port = secure.port;
	secure.protocol = url.protocol === 'ws:' ? 'wss:' : 'https:';
	secure.port = port === '80' ? '' : port;
	return secure;
}

const MAX_HOSTS = 2048;
let store: Promise<IDBPDatabase | null> | null = null;
/** this worker's view: every host when local, what it wrote itself when remote */
const hosts = new Map<string, HstsHost>();
let loaded: Promise<void> | null = null;
let loadedDone = false;
/** the site pool: a slot's worker asks the host origin's database (jarDB.ts) */
let remote: JarDB | null = null;

function setHost(key: string, value: HstsHost): void {
	hosts.delete(key);
	if (hosts.size >= MAX_HOSTS) {
		let drop = Math.max(1, MAX_HOSTS >> 3);
		for (const oldest of hosts.keys()) {
			hosts.delete(oldest);
			if (--drop === 0) break;
		}
	}
	hosts.set(key, value);
}

/** the site pool: keep the hosts in the host's database, over the jar's port */
export function useHstsRemote(db: JarDB) {
	remote = db;
}

function openStore(): Promise<IDBPDatabase | null> {
	if (!store) {
		let pending: Promise<IDBPDatabase | null> | null = null;
		pending = openStoreDB(HSTS_DATABASE, 1, {
			upgrade: (db) => {
				db.createObjectStore(HSTS_STORE);
			},
			blocking(_currentVersion, blockedVersion) {
				if (blockedVersion === null && store === pending) store = null;
			},
			terminated() {
				if (store === pending) store = null;
			},
		}).catch(() => {
			if (store === pending) store = null;
			return null;
		});
		store = pending;
	}
	return store;
}

const keyOf = (partition: string, host: string) => `${partition}\n${host}`;

const isHost = (value: unknown): value is HstsHost =>
	typeof value === 'object' &&
	value !== null &&
	typeof (value as HstsHost).partition === 'string' &&
	typeof (value as HstsHost).host === 'string' &&
	typeof (value as HstsHost).expires === 'number' &&
	typeof (value as HstsHost).subdomains === 'boolean';

function load(): Promise<void> {
	if (!loaded) {
		let pending: Promise<void> | null = null;
		pending = (async () => {
			try {
				const db = await openStore();
				if (!db) {
					if (loaded === pending) loaded = null;
					return;
				}
				const tx = db.transaction(HSTS_STORE, 'readonly');
				const values = (await tx.store.getAll()) as unknown[];
				await tx.done;
				for (let i = 0; i < values.length; i++) {
					const value = values[i];
					if (isHost(value)) {
						const key = keyOf(value.partition, value.host);
						if (!hosts.has(key)) setHost(key, value);
					}
				}
				loadedDone = true;
			} catch (error) {
				if (loaded === pending) loaded = null;
				// no store: this worker's answers only
			}
		})();
		loaded = pending;
	}
	return loaded;
}

/** write (or, with null, drop) one host, where it is kept */
function write(key: string, value: HstsHost | null): Promise<void> {
	if (value) setHost(key, value);
	else hosts.delete(key);
	const persist = (async () => {
		try {
			if (remote) {
				if (value) await remote.put(HSTS_STORE, value, key);
				else await remote.delete(HSTS_STORE, key);
				return;
			}
			const db = await openStore();
			if (!db) return;
			if (value) await db.put(HSTS_STORE, value, key);
			else await db.delete(HSTS_STORE, key);
		} catch (error) {
			// kept for this worker's life only
		}
	})();
	return persist;
}

/** the entry kept for a host in a partition, unexpired */
async function entryOf(
	partition: string,
	host: string,
	now: number,
): Promise<HstsHost | null> {
	const key = keyOf(partition, host);
	let entry: HstsHost | null;
	if (remote) {
		try {
			const kept = await remote.get(HSTS_STORE, key);
			entry = isHost(kept) ? kept : null;
		} catch (error) {
			// the host's page is gone: what this worker wrote
			entry = hosts.get(key) ?? null;
		}
	} else {
		if (!loadedDone) await load();
		entry = hosts.get(key) ?? null;
	}
	if (entry && entry.expires <= now) {
		await write(key, null);
		return null;
	}
	return entry;
}

/**
 * Whether an http (or ws) URL of `host` goes out over https in
 * `partition`: the host is kept, or a superdomain of it with
 * includeSubDomains (Chrome's GetDynamicSTSState walks the labels the same
 * way). Never for an IP literal.
 */
export async function hstsUpgrades(
	partition: string,
	host: string,
): Promise<boolean> {
	host = canonical(host);
	if (!host || ipLiteral(host)) return false;
	if (!remote) {
		if (!loadedDone) await load();
		if (!hosts.size) return false;
		const now = Date.now();
		for (let offset = 0; ;) {
			const domain = offset === 0 ? host : host.slice(offset);
			const key = keyOf(partition, domain);
			const entry = hosts.get(key);
			if (entry) {
				if (entry.expires <= now) {
					await write(key, null);
				} else if (offset === 0 || entry.subdomains) {
					return true;
				}
			}
			const dot = host.indexOf('.', offset);
			if (dot === -1) break;
			offset = dot + 1;
		}
		return false;
	}
	const now = Date.now();
	const pending: Promise<HstsHost | null>[] = [];
	for (let offset = 0; ;) {
		const domain = offset === 0 ? host : host.slice(offset);
		pending.push(entryOf(partition, domain, now));
		const dot = host.indexOf('.', offset);
		if (dot === -1) break;
		offset = dot + 1;
	}
	const entries = await Promise.all(pending);
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry && (i === 0 || entry.subdomains)) return true;
	}
	return false;
}

/**
 * A response of `url` came with `field` (its Strict-Transport-Security, or
 * null) in `partition`: kept, renewed or forgotten when it came over https
 * from a host that is not an IP literal, as Chrome takes it only from a
 * secure connection (one without certificate errors: the transport fails
 * any other)
 */
export async function noteHsts(
	partition: string,
	url: URL,
	field: string | null,
): Promise<void> {
	if (field === null || url.protocol !== 'https:') return;
	const host = canonical(url.hostname);
	if (!host || ipLiteral(host)) return;
	const directives = parseHsts(field);
	if (!directives) return;
	const key = keyOf(partition, host);
	if (!remote && !loadedDone) await load();
	if (directives.maxAge === 0) {
		// (a slot's worker cannot tell whether another slot's kept it)
		if (remote || hosts.has(key)) await write(key, null);
		return;
	}
	const expires = Date.now() + directives.maxAge * 1000;
	const subdomains = directives.includeSubDomains;
	const known = hosts.get(key);
	if (
		known &&
		known.subdomains === subdomains &&
		Math.abs(known.expires - expires) < RENEW_MS
	)
		return;
	await write(key, { partition, host, expires, subdomains });
}

/** forget the kept hosts `drop` says (every one without it) */
export async function forgetHsts(
	drop?: (entry: HstsHost) => boolean,
): Promise<void> {
	if (!drop) {
		hosts.clear();
		try {
			if (remote) await remote.clear(HSTS_STORE);
			else await (await openStore())?.clear(HSTS_STORE);
		} catch (error) {
			// nothing kept to clear
		}
		return;
	}
	let entries: HstsHost[];
	if (remote) {
		try {
			entries = ((await remote.getAll(HSTS_STORE)) as unknown[]).filter(isHost);
		} catch (error) {
			entries = [...hosts.values()];
		}
	} else {
		if (!loadedDone) await load();
		entries = [...hosts.values()];
	}
	for (const entry of entries)
		if (drop(entry)) await write(keyOf(entry.partition, entry.host), null);
}

/**
 * Forget what HSTS keeps of a site (its registrable `domain`): its hosts in
 * every partition, and every host its partitions keep (a partition's top
 * is a site), as a site's other data is forgotten
 */
export function forgetHstsOfSite(
	domain: string,
	domainOf: (host: string) => string,
): Promise<void> {
	return forgetHsts(({ partition, host }) => {
		const sp = partition.indexOf(' ');
		const top = sp === -1 ? partition : partition.slice(0, sp);
		const at = top.indexOf('//');
		return (
			domainOf(host) === domain || (at !== -1 && top.slice(at + 2) === domain)
		);
	});
}
