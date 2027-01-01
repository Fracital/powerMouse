// The scanner (rust/rwcss, a member of `core.wasm`) as its callers see it: a
// stylesheet, a declaration list or a single value rewritten, and where a
// document's inline scripts and styles stand. The CSS rewrite is the whole
// rewrite, done in the module (css-tree's tokenizer and parsers ported, the
// replacements spliced into the text there): what it asks of this thread is
// only what a URL routes to, since the base URL, the codec and the config
// live here. Its output is the JavaScript rewriter's byte for byte, so
// which of the two rewrote a sheet shows nowhere but in the time it took.
// The markup scan only finds; what is done with each element is
// src/prewrite.ts's own code. Every function answers null when this thread
// holds no scanner (or a scan it declined), and the caller then does the
// work in JavaScript as it always did. A rewrite made during a rewrite (a
// data: stylesheet a stylesheet imports) runs in an instance of its own
// (src/wasm/thread.ts).
import { isLocalURL } from '../cssURL';
import { routeCSS } from '../cssURLs';
import { routeBinary } from '../routeURL';
import StompURL from '../StompURL';
import type { RouteImport } from './module';
import { hasModule, heldModules, withInstance } from './thread';

/** the core module's member that rewrites styles and scans markup (src/wasm/module.ts MEMBERS) */
export const SCANNER = 'scanner';

// rust/rwcss/src/lib.rs
const MARKUP = 2;
const REWRITE_SHEET = 3;
const REWRITE_LIST = 4;
const REWRITE_VALUE = 5;
/** the text comes back as it was: there is no answer to copy out */
const UNCHANGED = 7;
/** the text has no parse: css-tree's loop over it would never end */
const STUCK = 8;

// rust/rwcss/src/rewrite.rs: what the module asks to have routed
/** a url() the expression found, a string of image-set() or src(): binary, and a failure says nothing */
const ROUTE_QUIET = 1;
// (2: a url() token, binary; routed like 1, and a failure is reported)
/** an @import's url(): a stylesheet */
const ROUTE_STYLE = 3;
/** an @import's string: a stylesheet, unless it is routed already */
const ROUTE_IMPORT = 4;

function isDataUrlPrefix(text: string): boolean {
	const len = text.length;
	let i = 0;
	while (i < len) {
		const c = text.charCodeAt(i);
		if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12) break;
		i++;
	}
	return (
		len - i >= 5 &&
		(text.charCodeAt(i) | 32) === 100 &&
		(text.charCodeAt(i + 1) | 32) === 97 &&
		(text.charCodeAt(i + 2) | 32) === 116 &&
		(text.charCodeAt(i + 3) | 32) === 97 &&
		text.charCodeAt(i + 4) === 58
	);
}

/**
 * What answers the module's routing calls while it rewrites CSS of the
 * document at `url`: the routed URL, or null to leave the piece as written
 * (the text is no URL, or an @import that is routed already), exactly where
 * `route` in src/rewriteCSS.ts and rewriteCSSValueURLs leave it.
 */
function styleRoute(url: StompURL): RouteImport {
	// made when the first URL is asked for: most values hold none that
	// routes
	let base: string | undefined;
	let seenBinary: Map<string, string | null> | undefined;
	let seenStyle: Map<string, string | null> | undefined;
	let lastKind = -1;
	let lastText: string | undefined;
	let lastResult: string | null | undefined;
	return (kind, text) => {
		if (kind === lastKind && text === lastText) return lastResult!;
		const isStyle = kind === ROUTE_STYLE || kind === ROUTE_IMPORT;
		if (!isStyle && seenBinary) {
			const hit = seenBinary.get(text);
			if (hit !== undefined) return hit;
		} else if (kind === ROUTE_STYLE && seenStyle) {
			const hit = seenStyle.get(text);
			if (hit !== undefined) return hit;
		}
		let result: string | null;
		try {
			// (an empty one loads nothing natively)
			if (
				kind === ROUTE_IMPORT &&
				(!text || text.startsWith(`${url.directory}css/`))
			)
				result = null;
			// a value's url(#id) names an element of the document (isLocalURL)
			else if (!isStyle && (isLocalURL(text) || isDataUrlPrefix(text)))
				result = null;
			// already routed (e.g. a URL whose real `#fragment` was kept instead of `#url(...)`)
			else if (url.directory && text.startsWith(url.directory)) result = null;
			else {
				base ??= url.toString();
				const parsed = new URL(text, base);
				if (!isStyle && parsed.protocol === 'data:') result = null;
				else if (url.directory && parsed.href.startsWith(url.directory))
					result = null;
				else {
					const resolved = StompURL.from(parsed, url);
					result = isStyle ? routeCSS(resolved, url) : routeBinary(resolved);
				}
			}
		} catch (error) {
			// a URL that does not parse loads nothing natively, and says
			// nothing: left as written
			if (kind !== ROUTE_QUIET && !(error instanceof TypeError))
				console.error(error);
			result = null;
		}
		if (!isStyle) {
			if (lastText !== undefined) {
				if (!seenBinary) {
					seenBinary = new Map();
					if (lastKind !== ROUTE_STYLE && lastKind !== ROUTE_IMPORT)
						seenBinary.set(lastText, lastResult!);
				}
				seenBinary.set(text, result);
			}
		} else if (kind === ROUTE_STYLE) {
			if (lastText !== undefined) {
				if (!seenStyle) {
					seenStyle = new Map();
					if (lastKind === ROUTE_STYLE) seenStyle.set(lastText, lastResult!);
				}
				seenStyle.set(text, result);
			}
		}
		lastKind = kind;
		lastText = text;
		lastResult = result;
		return result;
	};
}

/**
 * For a caller that can wait (the service worker's stylesheet route):
 * settles at once when this thread holds the scanner, and otherwise when
 * the compiles in flight are done. A worker that was just started is handed
 * the modules' bytes with its controller's handshake and has them compiled
 * 2 to 6 ms later, which is before the first stylesheet's body is in hand
 * (5 ms at the nearest, measured), so this is seldom a wait at all; without
 * it a sheet that did win that race was css-tree's. It never waits for
 * bytes that have not arrived (a controller still loading its modules).
 */
export function scannerSettled(): Promise<unknown> | void {
	if (!hasModule(SCANNER)) return heldModules();
}

/** the rewrites the module has in hand on this thread */
let inHand = 0;

/**
 * Whether the module is rewriting CSS on this thread now: what it is asked
 * to route can hold CSS of its own (the data: URL of an @import), and the
 * rewrite of that is asked of the module as the one around it was.
 */
export const rewritingStyles = (): boolean => inHand > 0;

/**
 * `text` rewritten by the module under `flags`, or null when it is
 * JavaScript's to rewrite: this thread holds no module that rewrites (none,
 * or one older than this glue), or it has INSTANCES rewrites in hand, one
 * inside another, already. Throws where css-tree would never have come
 * back.
 */
function rewritten(text: string, url: StompURL, flags: number): string | null {
	let result;
	inHand++;
	try {
		result = withInstance(
			SCANNER,
			(instance) => instance.exchange(text, flags),
			styleRoute(url),
		);
	} finally {
		inHand--;
	}
	if (result === null) return null;
	if ('output' in result) return result.output;
	if (result.status === UNCHANGED) return text;
	// thrown here, not inside the call: the instance is sound
	if (result.status === STUCK)
		throw new SyntaxError('Stomp: this CSS has no parse');
	return null;
}

/**
 * modifyCSS in the module: the stylesheet or declaration list `text` of
 * the document at `url` with every URL routed (`context` as modifyCSS
 * takes it), or null when JavaScript has to do it: this thread holds no
 * module, the sheet is nested deeper than the thread runs instances (a
 * data: stylesheet imported by the sheet being rewritten is the module's
 * too, down to the fourth), or the context is one it does not rewrite.
 */
export function rewriteStyles(
	text: string,
	url: StompURL,
	context: string,
): string | null {
	const flags =
		context === 'stylesheet'
			? REWRITE_SHEET
			: context === 'declarationList'
				? REWRITE_LIST
				: null;
	return flags === null ? null : rewritten(text, url, flags);
}

/** rewriteCSSValueURLs in the module: the url()s of a single value routed, or null as for rewriteStyles */
export function rewriteValueURLs(value: string, url: StompURL): string | null {
	return rewritten(value, url, REWRITE_VALUE);
}

/** an element's start tag attributes and its text, where they stand in the markup */
export type MarkupElement = [
	attributesStart: number,
	attributesEnd: number,
	textStart: number,
	textEnd: number,
];

/** what src/prewrite.ts's three expressions match in a document's markup */
export interface MarkupScan {
	/** the markup sets a base URL (`hasBase`) */
	base: boolean;
	/** every `<script>` element, in source order */
	scripts: MarkupElement[];
	/** every `<style>` element, in source order */
	styles: MarkupElement[];
}

/** parse the module's scan output directly without intermediate split/map arrays */
function parseMarkupAnswer(answer: string, max: number): MarkupScan | null {
	const found: MarkupScan = { base: false, scripts: [], styles: [] };
	let based = false;
	const total = answer.length;
	let pos = 0;

	while (pos < total) {
		let lineEnd = answer.indexOf('\n', pos);
		if (lineEnd === -1) lineEnd = total;
		if (lineEnd === pos) {
			pos++;
			continue;
		}
		if (lineEnd - pos < 3 || answer.charCodeAt(pos + 1) !== 32) return null;
		const kind = answer.charCodeAt(pos);
		let p = pos + 2;

		if (kind === 66 /* 'B' */) {
			let v = 0;
			if (p >= lineEnd) return null;
			while (p < lineEnd) {
				const d = answer.charCodeAt(p++) - 48;
				if (d < 0 || d > 9) return null;
				v = v * 10 + d;
				if (v > max) return null;
			}
			found.base = v === 1;
			based = true;
		} else if (kind === 74 /* 'J' */ || kind === 67 /* 'C' */) {
			let n0 = 0;
			let n1 = 0;
			let n2 = 0;
			let n3 = 0;
			for (let k = 0; k < 4; k++) {
				if (p >= lineEnd) return null;
				const start = p;
				let v = 0;
				while (p < lineEnd) {
					const c = answer.charCodeAt(p);
					if (c === 32) break;
					const d = c - 48;
					if (d < 0 || d > 9) return null;
					v = v * 10 + d;
					if (v > max) return null;
					p++;
				}
				if (p === start) return null;
				if (k < 3) {
					if (p >= lineEnd || answer.charCodeAt(p) !== 32) return null;
					p++;
				} else if (p !== lineEnd) {
					return null;
				}
				if (k === 0) n0 = v;
				else if (k === 1) n1 = v;
				else if (k === 2) n2 = v;
				else n3 = v;
			}
			(kind === 74 ? found.scripts : found.styles).push([n0, n1, n2, n3]);
		} else {
			return null;
		}

		pos = lineEnd + 1;
	}

	return based ? found : null;
}

/** the `<script>` and `<style>` elements of `markup`, and whether it sets a base URL */
export function scanMarkup(markup: string): MarkupScan | null {
	const answer = withInstance(SCANNER, (instance) => {
		const result = instance.call(markup, MARKUP);
		return 'output' in result ? result.output : null;
	});
	if (answer === null) return null;
	return parseMarkupAnswer(answer, markup.length);
}
