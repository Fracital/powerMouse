// How a script or style directive of the page's own policy judges a piece
// of the page's code (src/csp.ts): its nonce, its hash, its integrity, its
// URL and 'strict-dynamic', as Chrome judges them. The browser never gets
// the page's script-src or style-src (src/csp.ts browserPolicy); the inject
// enforces them with this (src/inject/dom/policyChecks.ts), and the workers
// read the hosts' part (hostsApply). In the document bundle, a deferred part
// with those checks (src/inject/dom/deferred.ts).
import { sourcesMatch } from './cspSources';
import { digest } from './sha';
import { base64Standard } from './sri';

const NONCE_OR_HASH = /^'(nonce-|sha(256|384|512)-)/i;
const HASH_SOURCE_RE = /^'(sha256|sha384|sha512)-([^']+)'$/i;

function isNonceOrHash(s: string): boolean {
	if (s.length < 8) return false;
	const c1 = s.charCodeAt(1) | 32;
	if (c1 === 110) {
		return NONCE_OR_HASH.test(s);
	}
	if (
		c1 === 115 &&
		(s.charCodeAt(2) | 32) === 104 &&
		(s.charCodeAt(3) | 32) === 97 &&
		s.charCodeAt(7) === 45
	) {
		return NONCE_OR_HASH.test(s);
	}
	return false;
}
const INTEGRITY_PART_RE =
	/^(sha256|sha384|sha512)-([A-Za-z0-9+/_=-]+)(?:\?.*)?$/i;
const WS_RE = /\s+/;

function hasKeyword(sources: string[], keyword: string): boolean {
	const len = keyword.length;
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (
			s.length === len &&
			(s === keyword ||
				(s.charCodeAt(0) === keyword.charCodeAt(0) &&
					s.toLowerCase() === keyword))
		)
			return true;
	}
	return false;
}

function nonceMatches(sources: string[], nonce: string): boolean {
	const wantLen = nonce.length + 8;
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (
			s.length === wantLen &&
			s.charCodeAt(0) === 39 &&
			s.charCodeAt(wantLen - 1) === 39 &&
			(s.charCodeAt(1) | 32) === 110 &&
			(s.charCodeAt(2) | 32) === 111 &&
			(s.charCodeAt(3) | 32) === 110 &&
			(s.charCodeAt(4) | 32) === 99 &&
			(s.charCodeAt(5) | 32) === 101 &&
			s.charCodeAt(6) === 45 &&
			s.slice(7, wantLen - 1) === nonce
		)
			return true;
	}
	return false;
}

/** whether a script or style directive's `sources` lets the page's inline code run without a nonce or hash */
export function inlineAllowed(sources: string[], directive: string): boolean {
	const isScript = directive.startsWith('script');
	let unsafeInline = false;
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (s.charCodeAt(0) !== 39) continue;
		if (isNonceOrHash(s)) return false;
		if (
			s.length === 15 &&
			(s === "'unsafe-inline'" || s.toLowerCase() === "'unsafe-inline'")
		)
			unsafeInline = true;
		else if (
			isScript &&
			s.length === 16 &&
			(s === "'strict-dynamic'" || s.toLowerCase() === "'strict-dynamic'")
		)
			return false;
	}
	return unsafeInline;
}

/**
 * Whether the hosts of a script or style directive's `sources` are the
 * worker's to apply to the document's requests: a list that lets a load
 * through by a nonce, a hash or 'strict-dynamic' judges it by its element,
 * which the worker never sees (the inject gives a load the page's policy
 * allows by its host the document's nonce, ./inject/dom/policyChecks.ts
 * codeNonce)
 */
export function hostsApply(sources: string[]): boolean {
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (
			s.charCodeAt(0) === 39 &&
			(isNonceOrHash(s) ||
				(s.length === 16 &&
					(s === "'strict-dynamic'" || s.toLowerCase() === "'strict-dynamic'")))
		)
			return false;
	}
	return true;
}

/** what `codeAllows` is asked of a piece of the page's own code */
export interface CodeItem {
	/** the real URL of an external script or style, or null for inline code */
	url?: URL | null;
	/** the page's own text of an inline script, style, handler or eval (for a hash) */
	text?: string | null;
	/** a script or style element's nonce attribute, as the page set it */
	nonce?: string | null;
	/** an external script's integrity attribute */
	integrity?: string | null;
	/** what 'self' means (the real URL of the document whose policy it is) */
	self?: URL;
	/** code made from a string that WebAssembly compilation allows under 'wasm-unsafe-eval' */
	wasm?: boolean;
	/** the element is the parser's or a document.write's (not DOM-inserted): 'strict-dynamic' does not propagate to it */
	parser?: boolean;
}

/**
 * Whether a script or style directive's `sources` let a specific piece of
 * the page's own code run, refuse or report, as Chrome judges it (measured,
 * Chrome 152 and 156). The browser never gets the page's script-src,
 * style-src or Trusted Types (browserPolicy); the inject enforces them
 * against the page's own code with this. `directive` is the effective
 * directive (CODE_DIRECTIVES); `script-src`/`style-src` stand for code made
 * from a string (eval, the Function constructor, a string timer, WebAssembly
 * compilation).
 */
export function codeAllows(
	sources: string[],
	directive: string,
	item?: CodeItem,
): boolean {
	// code made from a string: only 'unsafe-eval' (and 'wasm-unsafe-eval' for
	// WebAssembly compilation) lets it run
	if (directive === 'script-src' || directive === 'style-src') {
		if (hasKeyword(sources, "'unsafe-eval'")) return true;
		return !!item?.wasm && hasKeyword(sources, "'wasm-unsafe-eval'");
	}
	const attr = directive.endsWith('-attr');
	const script = directive.startsWith('script');
	const url = item?.url ?? null;
	const text = item?.text ?? null;
	const nonce = item?.nonce ?? null;
	const self = item?.self;
	// 'strict-dynamic' (script-src-elem only): a script the page inserts
	// through the DOM is let through whether inline or external (trust
	// propagates from the running script), host sources and 'unsafe-inline'
	// are ignored, and the parser's and document.write's need a nonce or hash
	if (script && !attr && hasKeyword(sources, "'strict-dynamic'")) {
		if (!item?.parser) return true;
		if (nonce && nonceMatches(sources, nonce)) return true;
		if (url === null) return text !== null && hashMatches(sources, text);
		return !!item.integrity && integrityMatches(sources, item.integrity);
	}
	if (url === null) {
		// inline: a <script>/<style>'s text, or a handler/style attribute
		if (!attr && nonce && nonceMatches(sources, nonce)) return true;
		if (inlineAllowed(sources, directive)) return true;
		if (text === null) return false;
		// a handler or style attribute is let through by its hash only with
		// 'unsafe-hashes'; a script or style element's by its hash alone
		if (attr)
			return (
				hasKeyword(sources, "'unsafe-hashes'") && hashMatches(sources, text)
			);
		return hashMatches(sources, text);
	}
	// an external script or style, named by its URL
	if (nonce && nonceMatches(sources, nonce)) return true;
	if (script && item?.integrity && integrityMatches(sources, item.integrity))
		return true;
	return sourcesMatch(sources, url, self ?? url);
}

/** whether one of `sources` is a hash of `text` (its UTF-8 bytes; base64 or base64url) */
export function hashMatches(sources: string[], text: string): boolean {
	if (!sources.length) return false;
	let made: Map<string, string> | null = null;
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (
			s.length < 10 ||
			s.charCodeAt(0) !== 39 ||
			(s.charCodeAt(1) | 32) !== 115
		)
			continue;
		const match = HASH_SOURCE_RE.exec(s);
		if (!match) continue;
		const name = match[1].toLowerCase() as 'sha256' | 'sha384' | 'sha512';
		let expected = made?.get(name);
		if (expected === undefined) {
			expected = digest(name, text);
			if (!made) made = new Map();
			made.set(name, expected);
		}
		if (expected === base64Standard(match[2])) return true;
	}
	return false;
}

/** whether one of `sources` is a hash an `integrity` attribute's metadata names */
export function integrityMatches(
	sources: string[],
	integrity: string,
): boolean {
	if (!integrity || !sources.length) return false;
	let wanted: Set<string> | null = null;
	for (let i = 0; i < sources.length; i++) {
		const s = sources[i];
		if (
			s.length < 10 ||
			s.charCodeAt(0) !== 39 ||
			(s.charCodeAt(1) | 32) !== 115
		)
			continue;
		const match = HASH_SOURCE_RE.exec(s);
		if (!match) continue;
		if (!wanted) wanted = new Set();
		wanted.add(`${match[1].toLowerCase()}-${base64Standard(match[2])}`);
	}
	if (!wanted) return false;
	const parts = integrity.split(WS_RE);
	for (let i = 0; i < parts.length; i++) {
		const match = INTEGRITY_PART_RE.exec(parts[i]);
		if (
			match &&
			wanted.has(`${match[1].toLowerCase()}-${base64Standard(match[2])}`)
		)
			return true;
	}
	return false;
}
