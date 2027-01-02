// HTTP authentication for the real origins (Basic, and Digest as RFC 7616
// has it), done here because the browser's own never applies: every
// proxied request is the worker's fetch through the transport, so a 401
// reaches the page as it came and the browser's auth cache never sees the
// site. As Chrome's auth cache does it (measured, Chrome 159, the http-auth
// suite):
//
// - a request carries nothing until the site challenges, unless an earlier
//   answer of the origin was kept for a directory that encloses its path
//   (the longest): then that is sent ahead, a Digest one with the kept
//   challenge's nonce and the next nonce count. A request with credentials
//   of its own (open()'s user and password, or the URL's, which the inject
//   sends as CREDENTIALS_HEADER) sends nothing ahead.
// - a challenge is answered once with the request's own credentials, else
//   with those kept for the challenge's realm and scheme of the origin; of
//   several challenges, Digest's (MD5, MD5-sess, SHA-256, SHA-256-sess,
//   qop=auth or none) before Basic's. What succeeds is kept for the realm,
//   with the directory of the URL, and its nonce count starts again.
// - a Digest challenge with stale=true for the realm just answered is
//   answered again with the same credentials and the new nonce.
// - credentials the site refuses (the page's own Authorization header
//   included) forget what the realm kept, and the page gets the 401.
//
// Never anything of one origin to another: every entry is the origin's
// (scheme, host and port), a redirect's next hop answers with no credentials
// the page gave for the first (the worker drops them, rewrites.ts), and a
// site's cookies forgotten (by the host, or by its Clear-Site-Data) forget
// its entries (forgetAuthorizations).
// NTLM and Negotiate are not answered: their handshakes are bound to one
// connection, which the transport's requests do not hold. The entries live
// as long as the worker, like the browser's for a session.
import { encodeBase64 } from '../base64';
import { md5 } from '../rtc/md5';
import { sha256Hex } from '../sha';

/** at most this many protection spaces are kept, the oldest dropped first */
const ENTRIES_KEPT = 64;
/** and this many directories of one, the oldest dropped first (as Chrome) */
const PATHS_KEPT = 10;
/** challenges answered for one request at most (a stale nonce, a new realm) */
const ROUNDS = 4;

export interface Identity {
	user: string;
	password: string;
}

interface Challenge {
	scheme: 'basic' | 'digest';
	realm: string;
	params: Map<string, string>;
}

interface Entry {
	origin: string;
	hostname: string;
	realm: string;
	scheme: Challenge['scheme'];
	identity: Identity;
	/** the challenge a Digest answer sent ahead is made from */
	challenge: Challenge;
	/** the nonce count the last Digest answer of this entry used */
	nonceCount: number;
	/** the directories sent ahead to, newest last */
	paths: string[];
	/** cached Basic Authorization header string */
	basicHeader?: string;
	/** cached Digest base HA1 = H(user:realm:password) */
	digestHa1?: string;
}

/** what a request sent: an Authorization this module made, and from what */
export interface Sent {
	authorization: string;
	scheme: Challenge['scheme'];
	realm: string;
	identity: Identity;
	/** sent ahead from an entry (nothing new is kept when it succeeds) */
	ahead: boolean;
}

const entries: Entry[] = [];

const directoryOf = (url: URL) =>
	url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);

const decode = (part: string) => {
	if (!part.includes('%')) return part;
	try {
		return decodeURIComponent(part);
	} catch (error) {
		return part;
	}
};

/**
 * The credentials the inject sent with a request (CREDENTIALS_HEADER:
 * `user:password`, each part percent-encoded as a URL's userinfo, then a
 * space and the URL they are for), if they are for `url`: a redirect's next
 * hop gets none (natively, the URL it was redirected to has none)
 */
export function requestIdentity(
	header: string | null,
	url: URL,
): Identity | null {
	if (header === null) return null;
	const space = header.indexOf(' ');
	const credentials = space < 0 ? header : header.slice(0, space);
	if (space >= 0) {
		const rawTarget = header.slice(space + 1);
		if (rawTarget !== url.href) {
			const tail = `${url.host}${url.pathname}${url.search}`;
			const schemeMatches =
				url.protocol === 'https:' &&
				rawTarget.length === 7 + tail.length &&
				rawTarget.startsWith('http://') &&
				rawTarget.endsWith(tail);
			if (!schemeMatches) {
				if (!rawTarget || rawTarget.indexOf(':') === -1) return null;
				let target: URL;
				try {
					target = new URL(rawTarget);
				} catch (error) {
					return null;
				}
				// Only matching schemes, or an http -> https upgrade, keep credentials.
				const schemeOk =
					target.protocol === url.protocol ||
					(target.protocol === 'http:' && url.protocol === 'https:');
				if (
					!schemeOk ||
					target.host !== url.host ||
					target.pathname !== url.pathname ||
					target.search !== url.search
				)
					return null;
			}
		}
	}
	const colon = credentials.indexOf(':');
	return {
		user: decode(colon < 0 ? credentials : credentials.slice(0, colon)),
		password: colon < 0 ? '' : decode(credentials.slice(colon + 1)),
	};
}

const encoder = new TextEncoder();
const utf8 = (text: string): Uint8Array => {
	const len = text.length;
	if (len > 128) return encoder.encode(text);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c > 127) return encoder.encode(text);
		out[i] = c;
	}
	return out;
};

/** the Basic Authorization value for `identity`, as UTF-8 */
function basic({ user, password }: Identity): string {
	return `Basic ${encodeBase64(utf8(`${user}:${password}`))}`;
}

/** the Digest algorithms Chrome answers, by their lowercase name */
const md5Hex = (text: string) => hex(md5(utf8(text)));
const ALG_MD5: [string, (text: string) => string] = ['MD5', md5Hex];
const ALG_MD5_SESS: [string, (text: string) => string] = ['MD5-sess', md5Hex];
const ALG_SHA256: [string, (text: string) => string] = ['SHA-256', sha256Hex];
const ALG_SHA256_SESS: [string, (text: string) => string] = [
	'SHA-256-sess',
	sha256Hex,
];
function digestAlgorithm(
	name: string,
): [string, (text: string) => string] | undefined {
	switch (name) {
		case 'md5':
			return ALG_MD5;
		case 'md5-sess':
			return ALG_MD5_SESS;
		case 'sha-256':
			return ALG_SHA256;
		case 'sha-256-sess':
			return ALG_SHA256_SESS;
		default:
			return undefined;
	}
}

const HEX2: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX2[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const hex = (bytes: Uint8Array) => {
	let text = '';
	for (let i = 0; i < bytes.length; i++) {
		text += HEX2[bytes[i]];
	}
	return text;
};

function quote(text: string): string {
	if (text.indexOf('"') === -1 && text.indexOf('\\') === -1) return `"${text}"`;
	let last = 0;
	let out = '"';
	const len = text.length;
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c === 34 || c === 92) {
			out += `${text.slice(last, i)}\\${c === 34 ? '"' : '\\'}`;
			last = i + 1;
		}
	}
	return last === 0 ? `"${text}"` : `${out}${text.slice(last)}"`;
}
const CNONCE_BYTES = new Uint8Array(8);

/** a Digest Authorization value for `identity`, as Chrome writes one */
function digest(
	{ user, password }: Identity,
	challenge: Challenge,
	method: string,
	url: URL,
	nonceCount: number,
	cachedHa1?: string,
): string {
	const { params, realm } = challenge;
	const named = params.get('algorithm')?.toLowerCase();
	const [algorithm, hash] = digestAlgorithm(named ?? 'md5')!;
	const nonce = params.get('nonce') ?? '';
	const opaque = params.get('opaque') ?? '';
	const qop = qopAuth(params.get('qop'));
	const uri = `${url.pathname}${url.search}`;
	const cnonce = hex(crypto.getRandomValues(CNONCE_BYTES));
	const nc =
		nonceCount >>> 0 === nonceCount
			? HEX2[(nonceCount >>> 24) & 0xff] +
				HEX2[(nonceCount >>> 16) & 0xff] +
				HEX2[(nonceCount >>> 8) & 0xff] +
				HEX2[nonceCount & 0xff]
			: nonceCount.toString(16).padStart(8, '0');
	let ha1 = cachedHa1 ?? hash(`${user}:${realm}:${password}`);
	if (algorithm.endsWith('-sess')) ha1 = hash(`${ha1}:${nonce}:${cnonce}`);
	const ha2 = hash(`${method}:${uri}`);
	const response = qop
		? hash(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`)
		: hash(`${ha1}:${nonce}:${ha2}`);
	let value = `Digest username=${quote(user)}, realm=${quote(realm)}, nonce=${quote(nonce)}, uri=${quote(uri)}`;
	if (named !== undefined) value += `, algorithm=${algorithm}`;
	value += `, response="${response}"`;
	if (opaque) value += `, opaque=${quote(opaque)}`;
	if (qop) value += `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
	return value;
}

/** whether a qop directive names auth (undefined: none was given) */
function qopAuth(qop: string | undefined): boolean {
	if (qop === undefined) return false;
	if (qop === 'auth') return true;
	let start = 0;
	for (;;) {
		const comma = qop.indexOf(',', start);
		let s = start;
		let e = comma < 0 ? qop.length : comma;
		while (s < e && qop.charCodeAt(s) <= 32) s++;
		while (e > s && qop.charCodeAt(e - 1) <= 32) e--;
		if (
			e - s === 4 &&
			(qop.charCodeAt(s) | 32) === 97 &&
			(qop.charCodeAt(s + 1) | 32) === 117 &&
			(qop.charCodeAt(s + 2) | 32) === 116 &&
			(qop.charCodeAt(s + 3) | 32) === 104
		)
			return true;
		if (comma < 0) return false;
		start = comma + 1;
	}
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
const T68_CHAR = new Uint8Array(128);
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~+/') {
	T68_CHAR[ch.charCodeAt(0)] = 1;
}

/**
 * The challenges of WWW-Authenticate values (each value may hold several),
 * their schemes lowercase, their auth-params by lowercase name (the first
 * of a name), unquoted
 */
function parseChallenges(
	values: string[],
): { scheme: string; params: Map<string, string> }[] {
	const challenges: { scheme: string; params: Map<string, string> }[] = [];
	for (let v = 0; v < values.length; v++) {
		const value = values[v];
		const len = value.length;
		let current: { scheme: string; params: Map<string, string> } | null = null;
		let i = 0;
		while (i < len) {
			while (i < len && (value.charCodeAt(i) === 44 || isWsAt(value, i))) i++;
			const tokStart = i;
			let tokHasUpper = false;
			while (i < len) {
				const c = value.charCodeAt(i);
				if (c >= 128 || !TOKEN_CHAR[c]) break;
				if (c >= 65 && c <= 90) tokHasUpper = true;
				i++;
			}
			if (i === tokStart) {
				if (i < len) i++;
				continue;
			}
			const tokEnd = i;
			let j = i;
			while (j < len && isWsAt(value, j)) j++;
			if (
				current &&
				j < len &&
				value.charCodeAt(j) === 61 &&
				(j + 1 >= len || value.charCodeAt(j + 1) !== 61)
			) {
				i = j + 1;
				while (i < len && isWsAt(value, i)) i++;
				let text: string;
				if (i < len && value.charCodeAt(i) === 34) {
					const qStart = i + 1;
					i = qStart;
					let hasEscape = false;
					while (i < len) {
						const c = value.charCodeAt(i);
						if (c === 92) {
							if (i + 1 >= len) break;
							hasEscape = true;
							i += 2;
							continue;
						}
						if (c === 34) break;
						i++;
					}
					const raw = value.slice(qStart, i);
					if (i < len && value.charCodeAt(i) === 34) i++;
					text = hasEscape ? unescapeBackslash(raw) : raw;
				} else {
					const uStart = i;
					while (i < len && value.charCodeAt(i) !== 44 && !isWsAt(value, i))
						i++;
					text = value.slice(uStart, i);
				}
				const rawName = value.slice(tokStart, tokEnd);
				const name = tokHasUpper ? rawName.toLowerCase() : rawName;
				if (!current.params.has(name)) current.params.set(name, text);
				continue;
			}
			const rawScheme = value.slice(tokStart, tokEnd);
			current = {
				scheme: tokHasUpper ? rawScheme.toLowerCase() : rawScheme,
				params: new Map(),
			};
			challenges.push(current);
			// a token68 (Negotiate's, NTLM's) is no auth-param
			let k = tokEnd;
			if (k < len && isWsAt(value, k)) {
				while (k < len && isWsAt(value, k)) k++;
				const t68Start = k;
				while (k < len) {
					const c = value.charCodeAt(k);
					if (c >= 128 || !T68_CHAR[c]) break;
					k++;
				}
				if (k > t68Start) {
					while (k < len && value.charCodeAt(k) === 61) k++;
					while (k < len && isWsAt(value, k)) k++;
					if (k === len || value.charCodeAt(k) === 44) i = k;
				}
			}
		}
	}
	return challenges;
}

/** the challenge Chrome answers among a 401's WWW-Authenticate values: Digest's before Basic's */
function chooseChallenge(values: string[]): Challenge | null {
	if (!values.length) return null;
	let chosen: Challenge | null = null;
	for (const { scheme, params } of parseChallenges(values)) {
		if (scheme === 'digest') {
			const algorithm = params.get('algorithm')?.toLowerCase() ?? 'md5';
			const qop = params.get('qop');
			if (
				params.has('realm') &&
				params.has('nonce') &&
				digestAlgorithm(algorithm) &&
				(qop === undefined || qopAuth(qop))
			)
				return { scheme, realm: params.get('realm')!, params };
		} else if (scheme === 'basic' && !chosen)
			chosen = { scheme, realm: params.get('realm') ?? '', params };
	}
	return chosen;
}

function find(
	origin: string,
	realm: string,
	scheme: Challenge['scheme'],
): number {
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (
			entry.origin === origin &&
			entry.realm === realm &&
			entry.scheme === scheme
		)
			return i;
	}
	return -1;
}

function answer(
	identity: Identity,
	challenge: Challenge,
	method: string,
	url: URL,
	nonceCount: number,
	ahead: boolean,
): Sent {
	return {
		authorization:
			challenge.scheme === 'basic'
				? basic(identity)
				: digest(identity, challenge, method, url, nonceCount),
		scheme: challenge.scheme,
		realm: challenge.realm,
		identity,
		ahead,
	};
}

/** what a request to `url` sends ahead of any challenge, or null */
export function authorizationAhead(url: URL, method: string): Sent | null {
	if (!entries.length) return null;
	const directory = directoryOf(url);
	const origin = url.origin;
	let found: Entry | null = null;
	let longest = -1;
	for (const entry of entries) {
		if (entry.origin !== origin) continue;
		for (const path of entry.paths)
			if (directory.startsWith(path) && path.length > longest) {
				found = entry;
				longest = path.length;
			}
	}
	if (!found) return null;
	if (found.scheme === 'basic') {
		if (found.basicHeader === undefined) {
			found.basicHeader = basic(found.identity);
		}
		return {
			authorization: found.basicHeader,
			scheme: 'basic',
			realm: found.realm,
			identity: found.identity,
			ahead: true,
		};
	}
	found.nonceCount++;
	if (found.digestHa1 === undefined) {
		const named = found.challenge.params.get('algorithm')?.toLowerCase();
		const [, hash] = digestAlgorithm(named ?? 'md5')!;
		found.digestHa1 = hash(
			`${found.identity.user}:${found.challenge.realm}:${found.identity.password}`,
		);
	}
	return {
		authorization: digest(
			found.identity,
			found.challenge,
			method,
			url,
			found.nonceCount,
			found.digestHa1,
		),
		scheme: 'digest',
		realm: found.realm,
		identity: found.identity,
		ahead: true,
	};
}

/** `sent` answered `url`'s challenge: keep it for its realm and the URL's directory */
function remember(url: URL, sent: Sent, challenge: Challenge) {
	const at = find(url.origin, sent.realm, sent.scheme);
	const entry: Entry =
		at >= 0
			? entries.splice(at, 1)[0]
			: {
					origin: url.origin,
					hostname: url.hostname,
					realm: sent.realm,
					scheme: sent.scheme,
					identity: sent.identity,
					challenge,
					nonceCount: 1,
					paths: [],
				};
	entry.identity = sent.identity;
	entry.challenge = challenge;
	entry.nonceCount = 1;
	entry.basicHeader = sent.scheme === 'basic' ? sent.authorization : undefined;
	entry.digestHa1 = undefined;
	const directory = directoryOf(url);
	const paths = entry.paths;
	let covered = false;
	for (let i = 0; i < paths.length; i++) {
		if (directory.startsWith(paths[i])) {
			covered = true;
			break;
		}
	}
	if (!covered) {
		let write = 0;
		for (let i = 0; i < paths.length; i++) {
			const p = paths[i];
			if (!p.startsWith(directory)) paths[write++] = p;
		}
		paths.length = write;
		paths.push(directory);
		if (paths.length > PATHS_KEPT) paths.shift();
	}
	entries.push(entry);
	if (entries.length > ENTRIES_KEPT) entries.shift();
}

/** forget what `url`'s origin kept for a realm whose credentials were refused */
function forget(url: URL, challenge: Challenge) {
	const at = find(url.origin, challenge.realm, challenge.scheme);
	if (at >= 0) entries.splice(at, 1);
}

interface Answered {
	status: number;
	headers: Headers;
	rawHeaders?: [string, string][];
	body?: ReadableStream | null;
}

const EMPTY_STRINGS: string[] = [];

function challengeValues(response: Answered): string[] {
	const raw = response.rawHeaders;
	if (!raw) {
		const header = response.headers.get('www-authenticate');
		return header ? [header] : EMPTY_STRINGS;
	}
	const values: string[] = [];
	for (let i = 0; i < raw.length; i++) {
		const name = raw[i][0];
		if (
			name === 'www-authenticate' ||
			(name.length === 16 &&
				(name.charCodeAt(0) | 32) === 119 &&
				name.toLowerCase() === 'www-authenticate')
		)
			values.push(raw[i][1]);
	}
	return values;
}

const ignore = () => {};

/**
 * Answer `response`'s challenges as the browser would, for a request to
 * `url` that may carry credentials and has no Authorization of the page's:
 * `sent` is what it sent ahead (authorizationAhead), `identity` the
 * credentials it brings (requestIdentity), and `send` makes the request
 * again with an Authorization. The last response is the page's.
 */
export async function authenticate<R extends Answered>(
	response: R,
	url: URL,
	method: string,
	sent: Sent | null,
	identity: Identity | null,
	send: (authorization: string) => Promise<R>,
): Promise<R> {
	let ownUsed = false;
	// the challenge `sent` answered (none for what went ahead)
	let answered: Challenge | null = null;
	for (let round = 0; ; round++) {
		if (response.status !== 401) {
			if (sent && !sent.ahead && answered) remember(url, sent, answered);
			return response;
		}
		const challenge = chooseChallenge(challengeValues(response));
		if (!challenge || round === ROUNDS) return response;
		let next: Sent;
		if (
			sent &&
			sent.scheme === challenge.scheme &&
			sent.realm === challenge.realm
		) {
			// a nonce that went stale: the same credentials, the new nonce
			const stale =
				challenge.scheme === 'digest'
					? challenge.params.get('stale')
					: undefined;
			if (
				stale !== undefined &&
				stale.length === 4 &&
				(stale === 'true' ||
					((stale.charCodeAt(0) | 32) === 116 &&
						(stale.charCodeAt(1) | 32) === 114 &&
						(stale.charCodeAt(2) | 32) === 117 &&
						(stale.charCodeAt(3) | 32) === 101))
			) {
				if (sent.ahead) {
					const at = find(url.origin, challenge.realm, 'digest');
					if (at >= 0) {
						entries[at].challenge = challenge;
						entries[at].nonceCount = 1;
						entries[at].digestHa1 = undefined;
					}
				}
				next = answer(sent.identity, challenge, method, url, 1, sent.ahead);
			} else {
				// refused: what the realm kept goes, and the page has the 401
				forget(url, challenge);
				return response;
			}
		} else if (identity && !ownUsed) {
			ownUsed = true;
			next = answer(identity, challenge, method, url, 1, false);
		} else {
			const at = find(url.origin, challenge.realm, challenge.scheme);
			if (at < 0) return response;
			next = answer(entries[at].identity, challenge, method, url, 1, false);
		}
		await response.body?.cancel().catch(ignore);
		sent = next;
		answered = challenge;
		response = await send(next.authorization);
	}
}

/**
 * The site refused the Authorization the page set itself on a request that
 * may carry credentials: what the challenge's realm kept goes, as natively
 */
export function refused(response: Answered, url: URL) {
	if (response.status !== 401 || !entries.length) return;
	const challenge = chooseChallenge(challengeValues(response));
	if (challenge) forget(url, challenge);
}

/**
 * The cookies of the hosts `matches` (every host, without it) were
 * forgotten, by the host or by a site's Clear-Site-Data: what their HTTP
 * authentication answered goes with them, as the browser's auth cache goes
 * with its cookies and other site data (Clear-Site-Data "cookies" clears it
 * too, measured in Chrome 159)
 */
export function forgetAuthorizations(matches?: (host: string) => boolean) {
	if (!matches) {
		entries.length = 0;
		return;
	}
	for (let i = entries.length - 1; i >= 0; i--)
		if (matches(entries[i].hostname)) entries.splice(i, 1);
}
