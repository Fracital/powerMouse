import type GenericCodec from './Codecs';
import { Config } from './config';
import type { ScriptFacts } from './csp';
import { accessExpression, helperNames } from './helperNames';
import type { modifyHTML } from './htmlShell';
import { rewriter } from './rewriters';
import { createDataURI, parseDataURI, routeURL } from './routeURL';
import type { SiteFacts } from './siteFacts';
import StompURL from './StompURL';
import { dataBody, fastCanonicalOrigin } from './urlShape';
import type { modifyXML } from './xmlShell';

/**
 * The route of a document. `form`: a GET form's action, whose query the
 * browser appends (the route redirects). `nested`: the document will be a
 * child frame of a proxied page (an iframe's src, or anything a nested
 * context navigates to): the origin of the top-level proxied page, which the
 * service worker uses as the site for cookies and fetch metadata, the way a
 * browser judges a nested frame's requests by its top, and never treats the
 * navigation as top-level. The kind is decided here, in the page realm, so a
 * hostile embedder holding the codec key could route a child as `html`: the
 * same trust boundary as every rewriting decision.
 */
/**
 * The expression of the rewrite of a javascript: URL body that is one
 * expression (`'<p>markup'`, `void 0`, `f()`), or null where the rewrite is
 * not one: statements, several expressions and anything that does not
 * parse keep their own completion value as written.
 */
function javascriptExpression(rewritten: string): string | null {
	const trimmed = rewritten.trim();
	const expression = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed;
	return rewriter('singleExpression')(`(${expression})`) ? expression : null;
}

/**
 * The shells of a data: document routeHTML writes, by name: the HTML one
 * (src/htmlShell.ts modifyHTML) and the XML one (src/xmlShell.ts
 * modifyXML), the worker's own, deferred parts in a page (no document
 * bundle carries them), made at the first such document. An XML document
 * with no XML shell goes as it is; an HTML one with no HTML shell, or one
 * that cannot be had, is refused: an empty document in its place, never its
 * markup unrewritten.
 */
let documentShell:
	| ((
			name: 'modifyHTML' | 'modifyXML',
	  ) => typeof modifyHTML | typeof modifyXML | undefined)
	| null = null;
export function setDocumentShells(shell: typeof documentShell) {
	documentShell = shell;
}

export function routeHTML(
	resource: StompURL,
	url: StompURL,
	config: Config,
	form = false,
	nested: string | false = false,
	/**
	 * a javascript: URL the policies of the document that navigates to it
	 * refuse (src/inject/dom/policyChecks.ts jsStarts): it only judges its
	 * code, which never compiles, so none of its declarations is made, as
	 * natively (a script that throws has declared its let)
	 */
	judged = false,
) {
	if (resource.url.protocol === 'data:') {
		const { mime, data, attributes } = parseDataURI(
			// the data is everything after `data:` but the fragment: a `?` in it
			// is data too, which the URL parser filed under `search`
			dataBody(resource.url),
		);
		// a document of its mime: an XML one gets the XML shell (the HTML one
		// is no well-formed XML), one that is no document (an image, text)
		// runs nothing and goes as it is (no type is text/plain)
		const essence =
			mime === '' ||
			mime === 'text/html' ||
			mime === 'image/svg+xml' ||
			mime === 'image/png' ||
			mime === 'text/plain'
				? mime
				: mime.trim().toLowerCase();
		const xml = isXMLDocumentMime(essence)
			? (documentShell?.('modifyXML') as typeof modifyXML | undefined)
			: undefined;
		if (!xml && essence !== 'text/html') return resource.url.href;
		if (xml)
			return createDataURI({
				mime,
				data: xml(data, url, config, essence),
				attributes,
			});
		let html: typeof modifyHTML | undefined;
		try {
			html = documentShell?.('modifyHTML') as typeof modifyHTML | undefined;
		} catch (error) {
			// (the part cannot be had: refused, below)
		}
		return createDataURI({
			mime,
			data: html ? html(data, url, config) : '',
			attributes,
		});
	}

	// `href="javascript:..."` runs its body as a classic script in the page:
	// rewrite it like one, or it sees the real top and the proxy's location
	if (resource.url.protocol === 'javascript:') {
		const source = resource.url.href.slice('javascript:'.length);
		let body = source;
		if (source.includes('%')) {
			try {
				body = decodeURIComponent(source);
			} catch (error) {
				// not percent-encoded
			}
		}
		// its functions' text is never written into a URL: kept by the inject
		// when it rewrites the URL, otherwise they read as rewritten
		const kept = { embed: false };
		const modifyJS = rewriter('modifyJS');
		const names = helperNames(config);
		const client = JSON.stringify(names.client);
		// The body runs in the window it navigates: in a fresh iframe that is
		// the frame's initial about:blank, which nothing injected, and the
		// rewritten code would throw on the access helper. The parent's client
		// injects the frame first (a page or a frame it already injected has
		// its own client, and nothing happens). A window with no parent is a
		// popup a link or a form opened by its target: its opener's client
		// injects it.
		const creator = `(parent===self?opener:parent)[${client}]`;
		const inject = `self[${client}]||(()=>{try{${creator}.injectChild(self)}catch(e){}})()`;
		// A javascript: URL whose value is a string replaces the document with
		// that markup, which nothing would inject: the frame or page would run
		// its scripts raw. For a single-expression body the string goes through
		// the client (the frame's own, else its parent's), which wraps it in
		// the shell like a blob document; other values pass through untouched.
		// (the code's positions read as its own: the map of its rewrite, kept
		// by the script it is a part of, rewriteJS.ts ScriptSource.apart)
		//
		// The page's policy judges the code as it runs, as Chrome judges a
		// javascript: URL as its navigation starts and runs, and its Trusted
		// Types: the access API's `csp` (src/inject/dom/Client.ts codeRuns),
		// handed the URL as the page wrote it, decoded (the violation's
		// sample, the default policy's value; percent-encoded here, the
		// browser decodes the URL before it runs it). Refused, nothing of the
		// code runs
		const csp = `${accessExpression(names.access)}.csp(0,${encodeURIComponent(JSON.stringify(`javascript:${body}`))}`;
		const refused = `${csp})`;
		if (judged) return `javascript:void (${inject},${refused})`;
		const head = `((r,c)=>typeof r==='string'&&c?c.javascriptDocument(r,document.URL):r)((${inject},${refused}?void 0:(`;
		const tail = `)),self[${client}]||(()=>{try{return ${creator}}catch(e){}})())`;
		const expression = rewriter('singleExpression')(body)
			? javascriptExpression(
					modifyJS(body, url, config, 'generic', '', { ...kept, head, tail }),
				)
			: null;
		if (expression === null)
			// statements: injected after their directive prologue, so a
			// 'use strict' stays one, and the rest stays the script's own (its
			// let and const the window's, its value the URL's): refused, `csp`
			// throws what the inject's listener takes before any of the page's
			// (DocumentClient codeRefusal)
			return `javascript:${modifyJS(body, url, config, 'generic', `void (${inject});${csp},1);`, kept)}`;
		return `javascript:${head}${expression}${tail}`;
	}

	return routeURL(
		`html${form ? ':form' : ''}${
			nested ? `:nested:${resource.codec.encode(nested)}` : ''
		}`,
		resource,
	);
}

/**
 * The top-level origin a routed document URL's kind names when it is a
 * nested document, else null. Works on any routed path (a request's own, or
 * its referrer's) of the controller whose codec is `codec`.
 */
export function nestedTopOf(
	pathname: string,
	directory: string,
	codec: GenericCodec,
): string | null {
	const mark = nestedMarkOf(pathname, directory, codec);
	if (mark === null) return null;
	const fast = fastCanonicalOrigin(mark);
	if (fast !== null) return fast;
	try {
		return new URL(mark).origin;
	} catch (error) {
		return null;
	}
}

/**
 * A nested route kind's marker as routeHTML was given it (src/partition.ts
 * nestedMark: the top origin, and whether a frame above the document is of
 * another site), or null for any other kind. A route the worker makes for
 * the same document (a redirect, a form's) passes it on. The kind holds it
 * as the codec writes a URL, so a nested document's address names its top
 * no more than its own URL.
 */
export function nestedMarkOfKind(
	kind: string,
	codec: GenericCodec,
): string | null {
	let encoded: string;
	if (kind.startsWith('html:nested:')) {
		encoded = kind.slice(12);
	} else if (kind.startsWith('html:form:nested:')) {
		encoded = kind.slice(17);
	} else {
		return null;
	}
	try {
		return codec.decode(encoded) || null;
	} catch (error) {
		return null;
	}
}

/** nestedMarkOfKind of a routed path's kind */
export function nestedMarkOf(
	pathname: string,
	directory: string,
	codec: GenericCodec,
): string | null {
	if (!pathname.startsWith(directory)) return null;
	const start = directory.length;
	const slash = pathname.indexOf('/', start);
	return nestedMarkOfKind(
		slash >= 0 ? pathname.slice(start, slash) : pathname.slice(start),
		codec,
	);
}

/** what a shell written on this thread says of its document's script policy when its caller says nothing: the inject's client's */
let shellFacts: (() => ScriptFacts | undefined) | null = null;
export function provideShellFacts(provider: () => ScriptFacts | undefined) {
	shellFacts = provider;
}

/**
 * What a shell written on this thread says of its document's `sync-xhr` state
 * when its caller names none: the inject's client's, which the documents it
 * builds (a blob:, an srcdoc, a document.write) inherit from it, as the
 * permissions policy is inherited (src/server/clientHints.ts)
 */
let shellSyncXHR: (() => boolean) | null = null;
export function provideShellSyncXHR(provider: () => boolean) {
	shellSyncXHR = provider;
}

/**
 * What a shell written on this thread says of sites when its caller names
 * none: the inject bundle hands on what it was told (src/inject/sites.ts),
 * the service worker names them with each document it serves
 */
let shellSites: (() => SiteFacts[]) | null = null;
export function provideShellSites(provider: () => SiteFacts[]): void {
	shellSites = provider;
}

/** the shell's script facts, sync-XHR verdict and sites, where a provider gave them (src/htmlShell.ts, src/xmlShell.ts) */
export const providedShell = () => ({
	facts: shellFacts?.(),
	syncXHRBlocked: shellSyncXHR?.(),
	sites: shellSites?.(),
});

/** the mimes an XML document is served under and parsed with */
export const XML_DOCUMENT_MIMES = [
	'image/svg+xml',
	'application/xhtml+xml',
	'text/xml',
	'application/xml',
];

const XML_MIME_RE = /^[\w!#$&^.-]+\/[\w!#$&^.+-]+\+xml$/;

/**
 * Whether the browser shows a document of this mime (an essence, lower
 * case) as an XML document, whose XHTML scripts run and whose
 * xml-stylesheet instructions load: Blink's IsXMLMIMEType, any `+xml` type
 * as well (an RSS or Atom feed)
 */
export function isXMLDocumentMime(mime: string): boolean {
	return (
		mime === 'image/svg+xml' ||
		mime === 'application/xhtml+xml' ||
		mime === 'text/xml' ||
		mime === 'application/xml' ||
		(mime.endsWith('+xml') && XML_MIME_RE.test(mime))
	);
}
