/**
 * The schemes Chrome's omnibox navigates to as typed, with their own
 * handling, minus `javascript:` (it runs in the page the user is on, which
 * here is the host's, not the proxied page) and the browser's own pages
 * (`chrome:` and friends, which have no proxied counterpart). Anything else
 * that looks like `scheme:rest` is searched, as the omnibox does for a
 * scheme no handler is registered for.
 */
function isPassedScheme(scheme: string): boolean {
	switch (scheme.length) {
		case 3:
			return scheme === 'ftp' || scheme === 'sms' || scheme === 'tel';
		case 4:
			return (
				scheme === 'http' ||
				scheme === 'file' ||
				scheme === 'blob' ||
				scheme === 'data'
			);
		case 5:
			return scheme === 'https' || scheme === 'about';
		case 6:
			return scheme === 'mailto';
		case 10:
			return scheme === 'filesystem';
		case 11:
			return scheme === 'view-source';
		default:
			return false;
	}
}

/**
 * Top-level names that are not public suffixes, so a host under them is not
 * unique and Chrome's omnibox does not upgrade it to https. (Chrome asks the
 * public suffix list; these are the common private ones.)
 */
function isPrivateTld(tld: string): boolean {
	switch (tld) {
		case 'localhost':
		case 'local':
		case 'test':
		case 'example':
		case 'invalid':
		case 'internal':
		case 'lan':
		case 'home':
		case 'corp':
		case 'intranet':
		case 'arpa':
		case 'onion':
			return true;
		default:
			return false;
	}
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** `host`: the host Chrome reaches over https when typed without a scheme */
function upgraded(host: string, port: boolean): boolean {
	if (port || host.startsWith('[') || IPV4.test(host)) return false;
	const dot = host.lastIndexOf('.');
	return dot >= 0 && !isPrivateTld(host.slice(dot + 1));
}

/**
 * Turns what a user typed into an address bar into a URL, as Chrome's
 * omnibox does:
 *
 * - a URL with a scheme the omnibox navigates to (`https:`, `ftp:`,
 *   `view-source:`, `data:`, `about:` ...; see PASSED) is kept, the scheme
 *   and host in lower case and spaces in the path encoded
 *   (`HTTPS://EXAMPLE.COM` is `https://example.com/`);
 * - a host with an optional port and path (`example.com/a b`,
 *   `localhost:8080`, `192.168.0.1`) gets a scheme: `https://` for a public
 *   host, the default of Chrome's omnibox since Chrome 90, and `http://`
 *   for one Chrome does not upgrade (an IP address, `localhost`, a single
 *   label, a private top-level name such as `.local` or `.test`, an address
 *   with a port). Chrome falls back to `http://` when the https load fails;
 *   a proxied frame shows the error page instead, and the user can type the
 *   `http://` address;
 * - anything else (words, a scheme nothing handles) is a search:
 *   `template` with `%s` replaced by the encoded text.
 */
export default class SearchBuilder {
	template: string;
	constructor(template: string) {
		this.template = template;
	}
	query(input: string): string {
		const text = input.trim();
		const search = () => this.template.replace('%s', encodeURIComponent(text));
		const scheme = /^([a-z][a-z\d+.-]*):(.*)$/is.exec(text);
		// `localhost:8080/x`, `example.com:443`: a host and its port
		let isPortSuffix = false;
		if (scheme) {
			const rest = scheme[2] ?? '';
			const rLen = rest.length;
			if (rLen > 0) {
				const r0 = rest.charCodeAt(0);
				if (r0 >= 48 && r0 <= 57) {
					let i = 1;
					while (i < rLen) {
						const c = rest.charCodeAt(i);
						if (c < 48 || c > 57) break;
						i++;
					}
					if (i === rLen) {
						isPortSuffix = true;
					} else {
						const b = rest.charCodeAt(i);
						isPortSuffix = b === 47 || b === 63 || b === 35;
					}
				}
			}
		}
		if (scheme && !isPortSuffix) {
			const rawScheme = scheme[1] ?? '';
			if (
				rawScheme !== 'https' &&
				rawScheme !== 'http' &&
				!isPassedScheme(rawScheme.toLowerCase())
			)
				return search();
			try {
				return new URL(text).href;
			} catch (error) {
				return search();
			}
		}
		// a host (no space, no user name), then a path, query or fragment,
		// which may have spaces in it
		const authority = /^[^/?#]*/.exec(text)?.[0] ?? '';
		const host = /^([^\s@:]+|\[[\d:a-f.]+\])(:\d+)?$/i.exec(authority);
		if (!host) return search();
		const name = (host[1] ?? '').toLowerCase();
		const lastDot = name.lastIndexOf('.');
		let dottedNonNumeric = false;
		if (
			lastDot > 0 &&
			lastDot < name.length - 1 &&
			name.charCodeAt(0) !== 46 &&
			name.indexOf('..') === -1
		) {
			for (let i = lastDot + 1; i < name.length; i++) {
				const c = name.charCodeAt(i);
				if (c < 48 || c > 57) {
					dottedNonNumeric = true;
					break;
				}
			}
		}
		const hostLike =
			name === 'localhost' ||
			name.endsWith('.localhost') ||
			name.startsWith('[') ||
			IPV4.test(name) ||
			// a dotted name whose last label is not a number (`1.5` is searched)
			dottedNonNumeric ||
			// a single label with a port (`intranet:8080`)
			!!host[2];
		if (!hostLike) return search();
		try {
			return new URL(
				`${upgraded(name, !!host[2]) ? 'https' : 'http'}://${text}`,
			).href;
		} catch (error) {
			return search();
		}
	}
}
