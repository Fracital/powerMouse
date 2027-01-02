import { LazyWeakMap } from '../ownCollections';
import type DocumentClient from './Client';
import cloneRawNode, {
	inertDocumentOf,
	parseHTMLContainer,
	releaseMarkup,
} from './cloneNode';
import { completeLength } from './writeTokenizer';

/**
 * What one document has pending between document.write calls: the tail of
 * the last call that was not a whole token yet (held back, prepended to
 * the next call), the elements the written markup left open, and the
 * script that wrote them (a different script's writes land among different
 * ancestors).
 */
interface WriteState {
	tail: string;
	stack: string[];
	script: Element | null;
	preludeChunks?: string[];
	preludeTail?: string;
}

const STATES = new LazyWeakMap<object, WriteState>();

// the comment appended to the markup before it is parsed: the open elements
// at the end of the write are its ancestors, and everything the serializer
// emits after it is an end tag the page did not write
const SENTINEL = 'stomp-write-end';
const SENTINEL_COMMENT = `<!--${SENTINEL}-->`;
const ELEMENT_NAME = /^[a-z][a-z0-9-]*$/;
const CLOSE_HEAD_RE = /<\/head\s*>/i;

/**
 * Advance past ASCII whitespace and HTML comments starting at `pos`.
 * Returns -1 when an HTML comment is still unclosed at the end of `text`.
 */
function skipIgnorable(text: string, pos: number): number {
	const len = text.length;
	while (pos < len) {
		const ch = text.charCodeAt(pos);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
			pos++;
			continue;
		}
		if (text.startsWith('<!--', pos)) {
			if (text.charCodeAt(pos + 4) === 62) {
				pos += 5;
				continue;
			}
			if (text.charCodeAt(pos + 4) === 45 && text.charCodeAt(pos + 5) === 62) {
				pos += 6;
				continue;
			}
			const end = text.indexOf('-->', pos + 4);
			const endBang = text.indexOf('--!>', pos + 4);
			if (endBang >= 0 && (end < 0 || endBang < end)) {
				pos = endBang + 4;
				continue;
			}
			if (end < 0) return -1;
			pos = end + 3;
			continue;
		}
		break;
	}
	return pos;
}

/** Match a single start/doctype tag at `pos` without scanning the rest of `text`. */
function matchTagAt(
	text: string,
	pos: number,
	prefix: string,
	requireWordBoundary: boolean,
): { raw: string; end: number } | null {
	const plen = prefix.length;
	if (pos + plen > text.length || text.charCodeAt(pos) !== 60) return null;
	for (let k = 1; k < plen; k++) {
		if ((text.charCodeAt(pos + k) | 32) !== (prefix.charCodeAt(k) | 32))
			return null;
	}
	const next = text.charCodeAt(pos + plen);
	if (
		requireWordBoundary &&
		next !== 62 &&
		next !== 47 &&
		next !== 32 &&
		next !== 9 &&
		next !== 10 &&
		next !== 13 &&
		next !== 12
	)
		return null;
	const gt = text.indexOf('>', pos + plen);
	if (gt < 0) return null;
	return { raw: text.slice(pos, gt + 1), end: gt + 1 };
}

/**
 * The document.write stream of a document, rewritten the way the browser's
 * own parser sees it: markup is tokenized across calls (an open tag, raw
 * text element or comment waits for the call that finishes it), and the
 * elements a call leaves open are reopened as context for the next one, so
 * `write('<div>'); write('x</div>')` makes one div with `x` inside rather
 * than a closed div followed by text and a dropped end tag.
 */
export default class WriteStream {
	readonly #client: DocumentClient;
	constructor(client: DocumentClient) {
		this.#client = client;
	}
	/** the state of `document` (any object the page called write on) */
	#state(document: object): WriteState {
		let state = STATES.get(document);
		if (!state) {
			state = { tail: '', stack: [], script: null };
			STATES.set(document, state);
		}
		return state;
	}
	/** nothing is pending any more (an explicit open, a close, the parser's end) */
	reset(document: object) {
		STATES.delete(document);
	}
	/**
	 * The text document.close() must still hand to the parser: the browser
	 * would see the unfinished tail at the end of its input the same way.
	 */
	take(document: object): string {
		const state = STATES.get(document);
		const chunks = state?.preludeChunks;
		const tail = state?.tail ?? '';
		this.reset(document);
		if (chunks?.length) {
			let combined = chunks[0];
			for (let i = 1; i < chunks.length; i++) combined += chunks[i];
			const found = this.#prelude(combined, true);
			if (found && found !== 'more') {
				const restState: WriteState = { tail: '', stack: [], script: null };
				return (
					found.markup +
					(found.rest ? this.#rewrite(found.rest, restState) : '')
				);
			}
			return combined;
		}
		return tail;
	}
	/**
	 * The markup to write now for `text`; the incomplete tail is kept.
	 * `opens`: this write opens a fresh document (just opened, or a write
	 * once the document had loaded), whose doctype and html, head and body
	 * tags are the document's own, not a fragment's.
	 */
	write(document: object, text: string, opens = false): string {
		const state = this.#state(document);
		// a fresh document's doctype and html, head and body tags go first, as
		// they are; the rest is this document's stream from there on (a tail
		// the write leaves unfinished waits for the next one). If a chunked
		// write opens <head> without closing it yet (e.g. a multi-MB script
		// inside <head> followed by <body id="..."> in a later chunk), hold
		// the chunks until </head> + <body> arrive so #rewrite's <div> parser
		// never strips <body> and its attributes.
		let prelude = '';
		if ((opens && !state.tail) || state.preludeChunks) {
			if (state.preludeChunks) {
				state.preludeChunks.push(text);
				// fast path while waiting for </head>: only scan the new chunk
				// plus the last 16 chars of the previous one
				if (
					state.preludeTail !== undefined &&
					!CLOSE_HEAD_RE.test(state.preludeTail + text)
				) {
					state.preludeTail = (state.preludeTail + text).slice(-16);
					return '';
				}
				state.preludeTail = undefined;
				let combined = state.preludeChunks[0];
				for (let i = 1; i < state.preludeChunks.length; i++) {
					combined += state.preludeChunks[i];
				}
				const found = this.#prelude(combined, false);
				if (found === 'more') {
					state.preludeChunks = [combined];
					return '';
				}
				state.preludeChunks = undefined;
				if (found) {
					prelude = found.markup;
					text = found.rest;
					state.tail = '';
					state.stack = [];
				} else {
					text = combined;
				}
			} else {
				const found = this.#prelude(text, false);
				if (found === 'more') {
					state.preludeChunks = [text];
					if (!CLOSE_HEAD_RE.test(text)) state.preludeTail = text.slice(-16);
					return '';
				}
				if (found) {
					prelude = found.markup;
					text = found.rest;
					state.tail = '';
					state.stack = [];
				}
			}
		}
		const script = this.#currentScript(document);
		if (state.script !== script) {
			state.script = script;
			state.stack = this.#ancestors(script);
		}
		const buffer = state.tail + text;
		const end = completeLength(buffer);
		state.tail = buffer.slice(end);
		if (end === 0) return prelude;
		return prelude + this.#rewrite(buffer.slice(0, end), state);
	}
	/**
	 * A fresh document's markup that starts with its prelude: the doctype
	 * as written, the html, head and body start tags with their attributes
	 * (routed by the hooks, as any element's) and the head's content
	 * rewritten as a fragment; `rest` is what follows, for the document's own
	 * stream (a tail it leaves unfinished waits for the next write). Returns
	 * `'more'` when a chunked write opened `<head>` and has not finished the
	 * prelude yet (unless `final` is set by `document.close()`), or `null`
	 * when the markup does not start with a prelude.
	 */
	#prelude(
		markup: string,
		final: boolean,
	): { markup: string; rest: string } | 'more' | null {
		let pos = skipIgnorable(markup, 0);
		if (pos < 0) return final ? null : 'more';
		const lead = markup.slice(0, pos);

		const doctype = matchTagAt(markup, pos, '<!doctype', false);
		if (doctype) {
			pos = skipIgnorable(markup, doctype.end);
			if (pos < 0) return final ? null : 'more';
		}

		const html = matchTagAt(markup, pos, '<html', true);
		if (html) {
			pos = skipIgnorable(markup, html.end);
			if (pos < 0) return final ? null : 'more';
		}

		const head = matchTagAt(markup, pos, '<head', true);
		let headContent = '';
		let headClosed = false;
		if (head) {
			const afterHead = markup.slice(head.end);
			const closeMatch = CLOSE_HEAD_RE.exec(afterHead);
			if (!closeMatch) {
				if (!final) return 'more';
				// document.close() with an unclosed <head>: emit the prelude up
				// to <head> and leave its content for the document's stream
				pos = head.end;
			} else {
				headClosed = true;
				headContent = afterHead.slice(0, closeMatch.index);
				pos = skipIgnorable(
					markup,
					head.end + closeMatch.index + closeMatch[0].length,
				);
				if (pos < 0) return final ? null : 'more';
				if (pos === markup.length && !final) return 'more';
			}
		}

		const body = matchTagAt(markup, pos, '<body', true);
		if (body) pos = body.end;
		else if (
			head &&
			!final &&
			pos + 5 <= markup.length &&
			markup.charCodeAt(pos) === 60 &&
			(markup.charCodeAt(pos + 1) | 32) === 98 &&
			(markup.charCodeAt(pos + 2) | 32) === 111 &&
			(markup.charCodeAt(pos + 3) | 32) === 100 &&
			(markup.charCodeAt(pos + 4) | 32) === 121 &&
			markup.indexOf('>', pos) < 0
		) {
			return 'more';
		}

		if (!doctype && !html && !head && !body) return null;
		const tag = (start: string | undefined, name: string) => {
			if (!start) return '';
			// the start tag's attributes on an element of the client's
			// document, through the hooks, serialized back as `name`'s
			let s = 0;
			const len = start.length;
			if (len > 1 && start.charCodeAt(0) === 60) {
				let i = 1;
				while (i < len) {
					const c = start.charCodeAt(i);
					if (
						(c >= 97 && c <= 122) ||
						(c >= 65 && c <= 90) ||
						(c >= 48 && c <= 57) ||
						c === 95
					) {
						i++;
					} else {
						break;
					}
				}
				if (i > 1) s = i;
			}
			let e = len;
			if (e > s && start.charCodeAt(e - 1) === 62) {
				e--;
				if (e > s && start.charCodeAt(e - 1) === 47) e--;
			}
			const attributes = s === 0 && e === len ? start : start.slice(s, e);
			const holder = parseHTMLContainer(
				`<div${attributes}></div>`,
				this.#client.global.document,
			);
			const div = this.#client.global.document.createElement('div');
			div.append(
				cloneRawNode([...holder.childNodes], this.#client.global.document),
			);
			const serialized = this.#client.innerHTMLOf(div);
			releaseMarkup(div);
			let open = '';
			if (
				serialized.length >= 5 &&
				serialized.charCodeAt(0) === 60 &&
				(serialized.charCodeAt(1) | 32) === 100 &&
				(serialized.charCodeAt(2) | 32) === 105 &&
				(serialized.charCodeAt(3) | 32) === 118
			) {
				const gt = serialized.indexOf('>', 4);
				if (gt !== -1) open = serialized.slice(4, gt);
			}
			return `<${name}${open}>`;
		};
		const headState: WriteState = { tail: '', stack: [], script: null };
		return {
			markup:
				lead +
				(doctype?.raw ?? '') +
				tag(html?.raw, 'html') +
				(head
					? `${tag(head.raw, 'head')}${headContent ? this.#rewrite(headContent, headState) : ''}${headClosed ? '</head>' : ''}`
					: '') +
				tag(body?.raw, 'body'),
			rest: markup.slice(pos),
		};
	}
	#currentScript(document: object): Element | null {
		const doc = document as { currentScript?: unknown };
		const script =
			'currentScript' in doc
				? doc.currentScript
				: this.#client.global.document.currentScript;
		return typeof script === 'object' ? (script as Element | null) : null;
	}
	/**
	 * The parser's stack of open elements when a parser-inserted script
	 * runs: the script's ancestors below the body (or head). What the script
	 * writes is inserted there, so an end tag it writes may close one of
	 * them.
	 */
	#ancestors(script: Element | null): string[] {
		const stack: string[] = [];
		for (let node = script?.parentElement; node; node = node.parentElement) {
			const name = node.localName;
			if (name === 'html' || name === 'head' || name === 'body') break;
			if (!ELEMENT_NAME.test(name)) return [];
			stack.push(name);
		}
		stack.reverse();
		return stack;
	}
	#rewrite(markup: string, state: WriteState): string {
		// a script copied while the page's markup is rewritten is copied at
		// once (a document no worker controls; see placeLoad)
		const writing = this.#client.writing;
		this.#client.writing = true;
		try {
			return this.#rewriteNow(markup, state);
		} finally {
			this.#client.writing = writing;
		}
	}
	#rewriteNow(markup: string, state: WriteState): string {
		const result = this.#parse(markup, state.stack);
		if (result) {
			state.stack = result.stack;
			return result.html;
		}
		// the context did not come out in front (the markup moved out of it,
		// as the parser's foster parenting does): the fragment on its own
		const bare = state.stack.length ? this.#parse(markup, []) : null;
		state.stack = bare ? bare.stack : [];
		return bare ? bare.html : this.#parseFlat(markup);
	}
	/**
	 * Parse `markup` with the open elements `stack` reopened in front of it,
	 * rewrite it, and serialize what the page wrote: the reopened context is
	 * cut off the front, the end tags the serializer added for elements
	 * still open are cut off the end.
	 */
	#parse(
		markup: string,
		stack: string[],
	): { html: string; stack: string[] } | null {
		const document = this.#client.global.document;
		let context = '';
		for (let i = 0; i < stack.length; i++) context += `<${stack[i]}>`;
		const container = parseHTMLContainer(
			context + markup + SENTINEL_COMMENT,
			document,
		);
		// the sentinel is the last node: its ancestors are the open elements
		const open: string[] = [];
		let node: Node | null = container.lastChild;
		while (node && node.nodeType === 1) {
			open.push((node as Element).localName);
			node =
				(node as Element).localName === 'template'
					? (node as HTMLTemplateElement).content.lastChild
					: node.lastChild;
		}
		if (!node || node.nodeType !== 8 || node.nodeValue !== SENTINEL)
			return null;
		const html = this.#serialize([...container.childNodes]);
		if (!html.startsWith(context)) return null;
		const at = html.lastIndexOf(SENTINEL_COMMENT);
		if (at < context.length) return null;
		return { html: html.slice(context.length, at), stack: open };
	}
	/** the markup as one complete fragment (what every write used to be) */
	#parseFlat(markup: string): string {
		return this.#serialize([
			...parseHTMLContainer(markup, this.#client.global.document).childNodes,
		]);
	}
	#serialize(nodes: Node[]): string {
		const document = this.#client.global.document;
		// the client's document (this hook also serves a child frame the
		// parent injected); scripts in the markup run when the parser sees
		// them, so they are rewritten here like the written page's (in an
		// inert document, see inertDocumentOf)
		const inert = inertDocumentOf(document);
		const div = inert.createElement('div');
		const client = this.#client;
		client.copyingMarkup = true;
		try {
			div.append(cloneRawNode(nodes, inert));
		} finally {
			client.copyingMarkup = false;
		}
		client.rewriteInlineScripts(div);
		const html = this.#client.innerHTMLOf(div);
		// a copy only to be serialized (see releaseMarkup)
		releaseMarkup(div);
		return html;
	}
}

/** a document's stream, made at its first write (a deferred part) */
export function writeStream(client: DocumentClient): WriteStream {
	return new WriteStream(client);
}
