import GenericCodec from './Codecs';
import { fragmentOf, queryOf } from './urlShape';

function isHttpOrHttps(s: string): boolean {
	if (s.length < 7 || s.charCodeAt(0) !== 104) return false;
	if (
		s.charCodeAt(1) !== 116 ||
		s.charCodeAt(2) !== 116 ||
		s.charCodeAt(3) !== 112
	)
		return false;
	const c4 = s.charCodeAt(4);
	if (c4 === 115) {
		return (
			s.length >= 8 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		);
	}
	return c4 === 58 && s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
}

export declare type urlLike = URL | string;

export function isUrlLike(object: unknown): object is urlLike {
	return (
		typeof object === 'string' ||
		(typeof object === 'object' &&
			(object instanceof URL ||
				// a URL of another realm's (a frame's bundle hands its client one)
				Object.prototype.toString.call(object) === '[object URL]'))
	);
}

/**
 * A document's fragment as its route holds it: `~` and the seal, or nothing
 * for an empty one. The mark tells it from a fragment the browser commits
 * as written for a moment (the inject's Fragment module), which a short one
 * could otherwise be read as a seal.
 */
export function sealFragmentText(
	codec: GenericCodec,
	fragment: string,
	stable = false,
): string {
	if (!fragment) return '';
	return `~${stable ? codec.encodeStable(fragment) : codec.encode(fragment)}`;
}

/**
 * A document route's fragment as the page wrote it: the text the seal
 * holds, or the fragment itself when it holds none (a route from before
 * fragments were sealed, the browser's own fragment navigation)
 */
export function openFragment(codec: GenericCodec, fragment: string): string {
	return sealedFragmentText(codec, fragment) ?? fragment;
}

/** the text a sealed fragment (without its `#`) holds, or null for one that is not sealed (StompURL's sealFragmentText) */
export function sealedFragmentText(
	codec: GenericCodec,
	fragment: string,
): string | null {
	if (!fragment.startsWith('~') || fragment.length < 2) return null;
	try {
		return codec.decode(fragment.slice(1)) || null;
	} catch (error) {
		return null;
	}
}

/**
 * A URL as STomp serves it: `chrome-extension://<id>/...` is the
 * extension's emulated origin, `https://<id>.invalid/...`
 * (src/extensions/origin.ts), so an extension URL a page or an extension
 * writes loads where Chrome loads it
 */
function isExtensionId(host: string): boolean {
	if (host.length !== 32) return false;
	for (let i = 0; i < 32; i++) {
		const c = host.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
}

const served = (url: URL) =>
	url.protocol === 'chrome-extension:' && isExtensionId(url.host)
		? // (what follows `chrome-extension://` and the id: its path, query and fragment)
			new URL(`https://${url.host}.invalid${url.href.slice(51)}`)
		: url;

export default class StompURL {
	codec: GenericCodec;
	directory: string;
	url: URL;
	/**
	 * The cache mark of the document whose routes these are (src/memoryMark.ts),
	 * when the caller names it ('' for none): the service worker's, set per
	 * request, and the rewriter library's, per call. Taken on from a
	 * reference; unset, a route takes its realm's.
	 */
	mark?: string;
	constructor(url: urlLike, reference: StompURL);
	constructor(url: urlLike, codec: GenericCodec, directory: string);

	constructor(
		url: urlLike,
		codec: GenericCodec | StompURL,
		directory?: string,
	) {
		if (codec instanceof StompURL) {
			const copy = codec;
			codec = copy.codec;
			directory = copy.directory;
			if (copy.mark !== undefined) this.mark = copy.mark;
		}

		if (isUrlLike(url)) {
			this.url = served(new URL(url));
		} else {
			throw new TypeError('Unknown overload');
		}

		if (typeof directory !== 'string') {
			throw new TypeError(`Directory wasn't string`);
		}

		this.codec = codec;
		this.directory = directory;
	}
	/**
	 * A StompURL of `url` itself, not of a copy: for a URL just parsed that
	 * nothing else holds (the hooks route every link a page writes, and the
	 * copy was one more parse of each)
	 */
	static of(url: URL, codec: GenericCodec, directory: string): StompURL {
		const made = Object.create(StompURL.prototype) as StompURL;
		made.codec = codec;
		made.directory = directory;
		made.url = served(url);
		made.mark = undefined;
		return made;
	}
	/**
	 * A StompURL of `url` itself, taking codec, directory and cache mark from
	 * `reference`: for a URL just parsed that nothing else holds.
	 */
	static from(url: URL, reference: StompURL): StompURL {
		const made = Object.create(StompURL.prototype) as StompURL;
		made.codec = reference.codec;
		made.directory = reference.directory;
		made.url = served(url);
		made.mark = reference.mark;
		return made;
	}
	/**
	 * The route's last segment: the URL without its fragment, sealed, and
	 * the fragment after it, an empty query or fragment kept
	 * (src/urlShape.ts). A document's fragment is sealed too
	 * (`sealFragment`, docs/codec.md); a subresource's stays as written,
	 * since the browser reads it there (an SVG sprite's `#icon`, a filter's
	 * `url(#blur)`), and it is never sent.
	 */
	encode(sealFragment = false) {
		const u = this.url;
		const href = u.href;
		const hash = href.indexOf('#');
		const bodyInput =
			isHttpOrHttps(href) && href.indexOf('@') === -1
				? hash === -1
					? href
					: href.slice(0, hash)
				: u.origin + u.pathname + queryOf(u);
		const body = this.codec.encode(bodyInput);
		if (hash === -1) return body;
		const fragment = fragmentOf(u);
		if (!fragment) return body;
		const text = fragment.slice(1);
		return `${body}#${sealFragment ? sealFragmentText(this.codec, text) : text}`;
	}
	toString() {
		return this.url.toString();
	}
}
