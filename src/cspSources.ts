// Whether a URL matches a source list of a page's own policy
// (src/csp.ts), as Chrome matches it: its schemes, hosts, ports, paths and
// 'self'. A file apart from src/csp.ts because the document bundle matches
// only where one of the page's policies governs a load or a navigation the
// inject judges itself: there this file is a deferred part
// (src/inject/dom/deferredParts.ts, made at the first such check,
// DocumentClient pageRefusals), and its 1.3 KB are in no document that
// makes none. The service worker and the worker bundles import it as any
// module.
import {
	isLocalScheme,
	isNetworkScheme,
	isScheme,
	type HopPolicy,
} from './csp';

/** whether `url` is refused by the enforced (`enforce`) or report-only policies of `policies` for `directive`, after a redirect */
export function hopRefusals(
	policies: HopPolicy[],
	directive: string,
	url: URL,
): HopPolicy[] {
	const n = policies.length;
	if (n === 0) return [];
	let out: HopPolicy[] | null = null;
	let lastSelf = '';
	let lastSelfUrl: URL | null = null;
	for (let i = 0; i < n; i++) {
		const policy = policies[i];
		if (policy[0] !== directive) continue;
		const self = policy[3];
		let selfUrl: URL;
		if (self === lastSelf && lastSelfUrl !== null) {
			selfUrl = lastSelfUrl;
		} else {
			try {
				selfUrl = new URL(self);
			} catch (error) {
				continue;
			}
			lastSelf = self;
			lastSelfUrl = selfUrl;
		}
		try {
			if (!sourcesMatch(policy[1], url, selfUrl, true)) {
				if (out === null) out = [policy];
				else out.push(policy);
			}
		} catch (error) {
			// skip malformed source list entry
		}
	}
	return out ?? [];
}

/**
 * Whether a frame-ancestors source list lets a document be framed by an
 * ancestor of `origin` ("null" for an opaque one, which matches nothing);
 * `self`: the framed document's real URL
 */
export function ancestorAllowed(
	sources: string[],
	origin: string,
	self: URL,
): boolean {
	if (origin === 'null') return false;
	try {
		// (an extension's page as the ancestor is judged as any origin)
		const n = sources.length;
		if (n === 0) return false;
		const facts = makeUrlFacts(new URL(`${origin}/`), self, false);
		for (let i = 0; i < n; i++) {
			if (sourceMatchesFacts(sources[i], facts)) return true;
		}
		return false;
	} catch (error) {
		return false;
	}
}

/** the default port for a scheme (no colon), or null for a scheme without one */
function defaultPort(scheme: string): number | null {
	switch (scheme) {
		case 'http':
		case 'ws':
			return 80;
		case 'https':
		case 'wss':
			return 443;
		case 'ftp':
			return 21;
		default:
			return null;
	}
}

function decodePath(text: string): string {
	if (text.indexOf('%') === -1) return text;
	const parts = text.split('/');
	for (let i = 0; i < parts.length; i++) {
		const seg = parts[i];
		if (seg.indexOf('%') === -1) continue;
		// Per CSP3 section 6.7.2.7, %2F/%2f must stay distinct from a path separator.
		let hasSlash = false;
		for (
			let idx = seg.indexOf('%2');
			idx !== -1;
			idx = seg.indexOf('%2', idx + 2)
		) {
			const c2 = seg.charCodeAt(idx + 2);
			if (c2 === 70 || c2 === 102) {
				hasSlash = true;
				break;
			}
		}
		if (!hasSlash) {
			try {
				parts[i] = decodeURIComponent(seg);
			} catch (error) {
				// leave invalid escape as-is
			}
			continue;
		}
		const chunks = seg.split(/(%2[fF])/);
		for (let j = 0; j < chunks.length; j += 2) {
			const chunk = chunks[j];
			if (chunk.indexOf('%') === -1) continue;
			try {
				chunks[j] = decodeURIComponent(chunk);
			} catch (error) {
				// leave invalid escape chunk as-is
			}
		}
		parts[i] = chunks.join('');
	}
	return parts.join('/');
}

/**
 * Whether a source's scheme (`allowed`, no colon) lets a URL of `scheme`
 * through per CSP3 scheme-part matching: `http` matches `http`, `https`,
 * `ws`, and `wss`; `https` matches `https` and `wss`; `ws` matches `ws` and
 * `wss`.
 */
function schemeMatches(allowed: string, scheme: string): boolean {
	if (allowed === scheme) return true;
	if (allowed === 'http')
		return scheme === 'https' || scheme === 'ws' || scheme === 'wss';
	if (allowed === 'https' || allowed === 'ws') return scheme === 'wss';
	return false;
}

const HOST_SOURCE =
	/^(?:([a-z][a-z0-9+.-]*):\/\/)?(\*|\[[0-9a-f:.]+\]|\*\.[^:/]+|[^*:/]+)(?::(\*|\d+))?(\/[^?#]*)?$/i;

interface UrlFacts {
	protocol: string;
	scheme: string;
	hostname: string;
	port: number | null;
	selfProtocol: string;
	selfScheme: string;
	selfOrigin: string;
	selfHostname: string;
	selfPort: string | null;
	selfPortNum: number | null;
	url: URL;
	redirected: boolean;
}

function makeUrlFacts(url: URL, self: URL, redirected: boolean): UrlFacts {
	const protocol = url.protocol;
	const scheme = protocol.slice(0, -1);
	const selfProtocol = self.protocol;
	const selfScheme = selfProtocol.slice(0, -1);
	return {
		protocol,
		scheme,
		hostname: url.hostname,
		port: url.port ? Number(url.port) : defaultPort(scheme),
		selfProtocol,
		selfScheme,
		selfOrigin: self.origin,
		selfHostname: self.hostname,
		selfPort: self.port || null,
		selfPortNum: self.port ? Number(self.port) : defaultPort(selfScheme),
		url,
		redirected,
	};
}

function isPlainHostSource(source: string): boolean {
	const len = source.length;
	if (len === 0) return false;
	for (let i = 0; i < len; i++) {
		const c = source.charCodeAt(i);
		// Reject ':', '/', '?', '#', '*' so only plain hostnames/IPv4/wildcards-handled-elsewhere hit fast path
		if (c === 58 || c === 47 || c === 63 || c === 35 || c === 42) return false;
	}
	return true;
}

function sourceMatchesFacts(source: string, f: UrlFacts): boolean {
	const len = source.length;
	if (len === 0) return false;
	const c0 = source.charCodeAt(0);
	if (c0 === 42 && len === 1) {
		// any network URL, or one of the page's own scheme
		return (
			isNetworkScheme(f.protocol) ||
			(f.scheme === f.selfScheme && !isLocalScheme(f.protocol))
		);
	}
	if (c0 === 39) {
		// 'self' (case-insensitive)
		if (
			len === 6 &&
			(source === "'self'" ||
				(source.charCodeAt(5) === 39 &&
					(source.charCodeAt(1) === 115 || source.charCodeAt(1) === 83) &&
					(source.charCodeAt(2) === 101 || source.charCodeAt(2) === 69) &&
					(source.charCodeAt(3) === 108 || source.charCodeAt(3) === 76) &&
					(source.charCodeAt(4) === 102 || source.charCodeAt(4) === 70)))
		) {
			if (f.selfOrigin === 'null') return false;
			// the page's own host and port by WebSocket too (CSP3 §6.7.2.6)
			if (
				(f.protocol === 'ws:' || f.protocol === 'wss:') &&
				f.hostname === f.selfHostname &&
				f.port === f.selfPortNum &&
				(f.protocol === 'wss:' || f.selfProtocol === 'http:')
			)
				return true;
			return hostSourceMatchesFacts(
				f.selfScheme,
				f.selfHostname,
				f.selfPort,
				null,
				f,
			);
		}
		return false;
	}
	if (source.charCodeAt(len - 1) === 58) {
		const lower = source.toLowerCase();
		if (isScheme(lower)) return schemeMatches(lower.slice(0, -1), f.scheme);
	}
	if (isPlainHostSource(source)) {
		return hostSourceMatchesFacts(null, source.toLowerCase(), null, null, f);
	}
	const sep = source.indexOf('://');
	if (sep > 0) {
		const hostStart = sep + 3;
		const scheme =
			sep === 5 && source.startsWith('https')
				? 'https'
				: sep === 4 && source.startsWith('http')
					? 'http'
					: sep === 3 && source.startsWith('wss')
						? 'wss'
						: sep === 2 && source.startsWith('ws')
							? 'ws'
							: '';
		if (scheme) {
			let hasUpper = false;
			const wildcard =
				hostStart + 1 < len &&
				source.charCodeAt(hostStart) === 42 &&
				source.charCodeAt(hostStart + 1) === 46;
			const checkStart = wildcard ? hostStart + 2 : hostStart;
			let ok = checkStart < len;
			for (let i = checkStart; i < len; i++) {
				const c = source.charCodeAt(i);
				if (c === 58 || c === 47 || c === 63 || c === 35 || c === 42) {
					ok = false;
					break;
				}
				if (c >= 65 && c <= 90) hasUpper = true;
			}
			if (ok) {
				if (!schemeMatches(scheme, f.scheme) || !f.hostname) return false;
				if (wildcard) {
					const suffix = hasUpper
						? source.slice(hostStart + 1).toLowerCase()
						: source.slice(hostStart + 1);
					if (!f.hostname.endsWith(suffix)) return false;
				} else {
					const host = hasUpper
						? source.slice(hostStart).toLowerCase()
						: source.slice(hostStart);
					if (host !== f.hostname) return false;
				}
				return f.port === defaultPort(f.scheme);
			}
		}
	}
	const match = HOST_SOURCE.exec(source);
	if (!match) return false;
	return hostSourceMatchesFacts(
		match[1]?.toLowerCase() ?? null,
		match[2].toLowerCase(),
		match[3] ?? null,
		match[4] ?? null,
		f,
	);
}

/**
 * Whether `url` matches the source expression `source` of a policy whose
 * own origin is `self` (the page's real URL), as Chrome matches it; paths
 * are not compared after a redirect. Keywords that are not about URLs
 * (nonces, hashes, 'unsafe-*') match nothing.
 */
export function sourceMatches(
	source: string,
	url: URL,
	self: URL,
	redirected = false,
): boolean {
	return sourceMatchesFacts(source, makeUrlFacts(url, self, redirected));
}

function hostSourceMatchesFacts(
	sourceScheme: string | null,
	host: string,
	port: string | null,
	path: string | null,
	f: UrlFacts,
): boolean {
	// no scheme: the page's own, with its upgrades
	const allowed = sourceScheme ?? f.selfScheme;
	if (!allowed || !schemeMatches(allowed, f.scheme)) return false;
	if (!f.hostname) return false;
	if (host === '*') {
		// any host
	} else if (host.startsWith('*.')) {
		const tailLen = host.length - 1;
		const hLen = f.hostname.length;
		if (hLen < tailLen) return false;
		const offset = hLen - tailLen;
		for (let i = 0; i < tailLen; i++) {
			if (f.hostname.charCodeAt(offset + i) !== host.charCodeAt(1 + i)) {
				return false;
			}
		}
	} else if (host !== f.hostname) return false;
	// no port: the URL's scheme's default; a source's port 80 lets 443 through
	if (port !== '*') {
		if (
			port === null
				? f.port !== defaultPort(f.scheme)
				: f.port !== Number(port) &&
					!(
						port === '80' &&
						f.port === 443 &&
						(f.scheme === 'https' || f.scheme === 'wss')
					)
		)
			return false;
	}
	if (path && !f.redirected) {
		const wanted = decodePath(path);
		const actual = decodePath(f.url.pathname);
		if (wanted.endsWith('/') ? !actual.startsWith(wanted) : actual !== wanted)
			return false;
	}
	return true;
}

/**
 * An extension's resource (`chrome-extension:` as the page wrote it, or its
 * emulated origin, `https://<id>.invalid`,
 * src/extensions/origin.ts): Chrome lets `chrome-extension:` loads
 * through every page's policy (the scheme bypasses Content Security
 * Policy), so an extension's script a content script adds to a page runs
 * under the page's script-src (measured, Chrome 157)
 */
function isExtensionResourceHost(host: string): boolean {
	if (host.length !== 40 || !host.endsWith('.invalid')) return false;
	for (let i = 0; i < 32; i++) {
		const c = host.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
}

/** whether `url` matches a directive's `sources` ('none' alone, or nothing, matches nothing; an extension's resource, everything) */
export function sourcesMatch(
	sources: string[],
	url: URL,
	self: URL,
	redirected = false,
): boolean {
	if (
		url.protocol === 'chrome-extension:' ||
		(url.protocol === 'https:' && isExtensionResourceHost(url.hostname))
	)
		return true;
	const n = sources.length;
	if (n === 0) return false;
	const facts = makeUrlFacts(url, self, redirected);
	for (let i = 0; i < n; i++) {
		if (sourceMatchesFacts(sources[i], facts)) return true;
	}
	return false;
}
