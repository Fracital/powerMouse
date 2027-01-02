// The page's markup, handed to the written document as it is parsed.
//
// The client used to parse the whole markup, copy all of it through the
// hooks and write it in one task: the page painted nothing and loaded
// nothing (not its stylesheets in the head) until every node was copied and
// parsed again, 1.5 s on a 5 MB page and twice that on CNN. Natively the
// parser builds the page as the bytes come and paints between its tasks.
//
// Here the markup goes into an inert document's parser (no frame: nothing
// loads, no script runs), which is the same tree a parse of the whole
// would make, built as far as the markup goes. A node the parser can no
// longer change is copied through the hooks and written; an element it
// may still add to is written as its start tag, its children follow as
// they are done, and its end tag once the parser has moved past it. What is
// written is the whole tree's serialization, cut in pieces, so the written
// document's parser builds the tree the whole one would have.
//
// The parser changes only the open elements' last children, but for a few
// rules, which decide what may be written early:
// - foster parenting puts text and elements before an open table, and the
//   adoption agency moves what an open formatting element holds: neither
//   is ever written as a start tag, only whole once the parser is past it,
//   and a text right before an open table waits with it;
// - after the head ends and before the body starts, a meta, link, style or
//   script still lands in the head: the head is written whole once the
//   body is there (its first <base> is then known, which every URL of the
//   page resolves against, as when the whole markup was copied);
// - a later <html> or <body> tag adds attributes to the root or the body:
//   they are written again as such a tag, which the written document's
//   parser merges the same way;
// - a <frameset> replaces a body that holds nothing yet: nothing of the
//   body is written before it holds an element or text that keeps it.
//
// The last child of an open element is the one node the parser may still
// add to, and the tree does not say whether it will. Natively the piece is
// painted as it is, up to its end, and so it is written here as far as the
// parse can tell it is done (#done, #partly): a void element, a comment or
// a raw text element (a piece never ends inside one) is whole, an element
// is closed once the piece ended with its end tag, and a text is written as
// it stands, what the parser adds to it after.

import { trustedHTML } from '../trusted';

const uncurry = Function.prototype.bind.bind(Function.prototype.call) as <
	This,
	Args extends unknown[],
	Return,
>(
	fn: (this: This, ...args: Args) => Return,
) => (target: This, ...args: Args) => Return;
const STREAM_OPT = { stream: true };
const NON_SPACE_RE = /\S/;

const nodeType = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'nodeType',
)!.get!;
const firstChild = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'firstChild',
)!.get!;
const nextSibling = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'nextSibling',
)!.get!;
const nodeValue = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'nodeValue',
)!.get!;
const localName = Reflect.getOwnPropertyDescriptor(
	Element.prototype,
	'localName',
)!.get!;
const namespaceURI = Reflect.getOwnPropertyDescriptor(
	Element.prototype,
	'namespaceURI',
)!.get!;
const documentElement = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'documentElement',
)!.get!;
/** a document's root, by the browser's own getter */
export const rootOf = (document: Document): Element | null =>
	Reflect.apply(documentElement, document, []);
const bodyOf = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'body',
)!.get!;
/** whether `document` has a body (by the browser's own) */
export const hasBody = (document: Document) =>
	Reflect.apply(bodyOf, document, []) !== null;
const doctypeOf = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'doctype',
)!.get!;
const doctypeName = Reflect.getOwnPropertyDescriptor(
	DocumentType.prototype,
	'name',
)!.get!;
const getAttributeNames = Element.prototype.getAttributeNames;
const removeAttribute = Element.prototype.removeAttribute;
const cloneNode = Node.prototype.cloneNode;
const appendChild = uncurry(Node.prototype.appendChild);
const removeChild = uncurry(Node.prototype.removeChild);
const replaceChildren = Element.prototype.replaceChildren;
/** `element` emptied, by the browser's own */
export const empty = (element: Element) =>
	Reflect.apply(replaceChildren, element, []);
const createElement = Document.prototype.createElement;
const documentOpen = Document.prototype.open;
const documentWrite = Document.prototype.write;
const documentClose = Document.prototype.close;
const clock = performance;
const clockNow = Performance.prototype.now;
/** the clock's time, by the browser's own (taken before page code ran) */
export const now = (): number => Reflect.apply(clockNow, clock, []);

/** how long the first pass may copy (the head and what is first to paint) */
export const FIRST_PASS_MS = 4;
/** how long any later pass may */
export const PASS_MS = 20;
/** how long the pass after the page's first write waits for the frame that draws it */
export const FRAME_WAIT_MS = 50;
/** how long the writes of one task may run before the next piece waits for a frame */
export const YIELD_MS = 50;
/**
 * what is copied is written once there is this much of it (a quarter of
 * what is written already, from WRITE_CHARS up to WRITE_MAX), or once the
 * last write is WRITE_MS old (or the parse has nothing more for now): the
 * browser lays out and paints the page after each task that changed it, all
 * of it each time, where natively a loading page is drawn every 250 to 300
 * KB of its markup. Written after each pass, a 20 MB page was laid out 290
 * times (natively 70) and took three times as long to load
 */
export const WRITE_CHARS = 256 * 1024;
export const WRITE_MAX = 1024 * 1024;
export const WRITE_MS = 250;

const HTML = 'http://www.w3.org/1999/xhtml';
// elements whose start tag may be written while the parser still adds to
// them: none moves, none is a table's or a formatting element
function isOpenTag(tag: string): boolean {
	switch (tag) {
		case 'html':
		case 'body':
		case 'div':
		case 'section':
		case 'article':
		case 'main':
		case 'header':
		case 'footer':
		case 'nav':
		case 'aside':
		case 'ul':
		case 'ol':
		case 'li':
		case 'dl':
		case 'dd':
		case 'dt':
		case 'form':
		case 'p':
		case 'center':
		case 'blockquote':
		case 'figure':
		case 'figcaption':
		case 'details':
		case 'fieldset':
		case 'address':
		case 'hgroup':
		case 'search':
		case 'menu':
			return true;
		default:
			return false;
	}
}
// what a body can hold while a <frameset> could still replace it
function isFramesetOk(tag: string): boolean {
	return (
		tag === 'script' ||
		tag === 'style' ||
		tag === 'link' ||
		tag === 'meta' ||
		tag === 'noscript' ||
		tag === 'template' ||
		tag === 'base' ||
		tag === 'title'
	);
}
// elements whose text runs to their end tag (raw text) or that never hold anything (void)
function isClosedTag(tag: string): boolean {
	switch (tag) {
		case 'script':
		case 'style':
		case 'title':
		case 'textarea':
		case 'xmp':
		case 'iframe':
		case 'noembed':
		case 'noframes':
		case 'area':
		case 'base':
		case 'br':
		case 'col':
		case 'embed':
		case 'hr':
		case 'img':
		case 'input':
		case 'keygen':
		case 'link':
		case 'meta':
		case 'param':
		case 'source':
		case 'track':
		case 'wbr':
			return true;
		default:
			return false;
	}
}
/** complete nodes copied together, then the clock is read */
const RUN = 64;

/**
 * The markup a client writes as its parse goes. `copy` makes the written
 * markup of `from`'s children (the holder, an element in the parse's tree,
 * so that what stands before a node is still there), or with `shallow` of
 * `from` alone, as its start tag and end tag, through the hooks. `watch` is
 * shown each element before it is copied, in the order of the markup, while
 * it is still where the parse put it, until it answers true.
 */
export default class PageStream {
	readonly #parse: Document;
	readonly #copy: (from: Element, shallow: boolean) => string;
	#watch: ((element: Element) => boolean) | null;
	readonly #holder: Element;
	/** the parse's elements whose start tag is written and end tag not yet */
	readonly #open: Element[] = [];
	/** the attributes written of the root and the body */
	readonly #written = new Map<Element, number>();
	#started = false;
	#ended = false;
	#kept = false;
	/**
	 * the names of the end tags the markup so far ends with (only white
	 * space between them), each between spaces
	 */
	#closing = ' ';
	/** a last text written as far as it went (#partly), and how far */
	#partial: Node | null = null;
	#partialLength = 0;
	/**
	 * `document`: the inert document the parse is made in, or with `whole`
	 * the parse of all of the markup
	 */
	constructor(
		document: Document,
		copy: (from: Element, shallow: boolean) => string,
		watch: (element: Element) => boolean,
		whole = false,
	) {
		const parse = (this.#parse = document);
		if (whole) this.#ended = true;
		else Reflect.apply(documentOpen, parse, []);
		this.#copy = copy;
		this.#watch = watch;
		this.#holder = Reflect.apply(createElement, parse, ['div']) as Element;
	}
	/** more of the page's markup, which ends between whole tokens (`end`: the last of it) */
	add(markup: string, end: boolean) {
		if (this.#ended) return;
		if (markup) {
			this.#closing = endTags(markup, this.#closing);
			Reflect.apply(documentWrite, this.#parse, [trustedHTML(markup)]);
		}
		if (end) {
			Reflect.apply(documentClose, this.#parse, []);
			this.#ended = true;
		}
	}
	/** everything is written */
	get done(): boolean {
		return this.#ended && this.#started && !this.#open.length;
	}
	/** what is written is the head (all of it so far) and not yet the body */
	get beforeBody(): boolean {
		const open = this.#open;
		return (
			!this.#ended &&
			(open.length === 1 || (open.length === 2 && isNamed(open[1]!, 'head')))
		);
	}
	/**
	 * The markup that can be written now, about until `deadline` (the
	 * clock's), or '' while the parse has nothing more that is done
	 */
	take(deadline: number): string {
		const parse = this.#parse;
		let out = '';
		if (!this.#started) {
			const root = Reflect.apply(
				documentElement,
				parse,
				[],
			) as Element | null;
			if (!root) return '';
			const doctype = Reflect.apply(doctypeOf, parse, []);
			if (doctype)
				out += `<!DOCTYPE ${Reflect.apply(doctypeName, doctype, [])}>`;
			this.#started = true;
			// a small page there all of: copied at once, as it always was
			if (this.#small(root)) {
				this.#watch?.(root);
				const holder = this.#holder;
				appendChild(holder, root);
				appendChild(parse, holder);
				try {
					return out + this.#copy(holder, false);
				} finally {
					removeChild(parse, holder);
					empty(holder);
				}
			}
			out += this.#start(root);
			this.#open.push(root);
		}
		out += this.#merged();
		const holder = this.#holder;
		let run = 0;
		const flush = () => {
			if (!run) return '';
			run = 0;
			return this.#copied();
		};
		for (;;) {
			const open = this.#open;
			const parent = open[open.length - 1];
			if (!parent) break;
			const child = Reflect.apply(firstChild, parent, []) as Node | null;
			// (below an element the parser is past, every node is done)
			const closed = this.#closed(open.length - 1);
			if (child !== null && (closed || this.#done(child, parent))) {
				// a large element is written in pieces all the same
				if (this.#opens(child, parent) && large(child as Element)) {
					out += flush();
					out += this.#start(child as Element);
					open.push(child as Element);
					if (now() > deadline) break;
					continue;
				}
				if (
					this.#watch &&
					Reflect.apply(nodeType, child, []) === 1 &&
					this.#watch(child as Element)
				)
					this.#watch = null;
				// (what of a text is written already is not again)
				if (child === this.#partial) {
					Reflect.apply(deleteData, child, [0, this.#partialLength]);
					this.#partial = null;
				}
				appendChild(holder, child);
				if (++run < RUN) continue;
				out += flush();
				if (now() > deadline) break;
				continue;
			}
			out += flush();
			if (child === null) {
				if (!closed) break;
				out += `</${Reflect.apply(localName, parent, [])}>`;
				open.pop();
				// written: gone from the parse, as a copied node is (the parser
				// is past it)
				const above = open[open.length - 1];
				if (above) removeChild(above, parent);
				continue;
			}
			// (a head still coming is written as it comes, as the parser runs
			// a head's scripts and loads its links before it ends)
			if (
				!this.#opens(child, parent) &&
				!(
					open.length === 1 &&
					Reflect.apply(nodeType, child, []) === 1 &&
					isNamed(child, 'head')
				)
			) {
				out += this.#partly(child, parent);
				break;
			}
			out += this.#start(child as Element);
			open.push(child as Element);
			if (now() > deadline) break;
		}
		return out + flush();
	}
	/**
	 * All of a small page's markup, copied now (take), when the whole page
	 * is in the parse and nothing of it is taken yet; else null. The client
	 * copies such a page before it opens the document for it, as it always
	 * did: the copy and the write that runs the page's scripts are tasks of
	 * their own then (prewrite's page of 1 MB of inline scripts had its
	 * longest task 8 ms longer with both in one)
	 */
	takeWhole(): string | null {
		if (this.#started || !this.#ended) return null;
		const root = Reflect.apply(
			documentElement,
			this.#parse,
			[],
		) as Element | null;
		return root && this.#small(root) ? this.take(Infinity) : null;
	}
	/** whether the parse, all there, is a page small enough to copy in one call */
	#small(root: Element): boolean {
		return (
			this.#ended &&
			(Reflect.apply(
				collectionLength,
				Reflect.apply(getElementsByTagName, root, ['*']),
				[],
			) as number) <=
				RUN * 8
		);
	}
	/** an element's start tag, as written */
	#start(element: Element): string {
		const name = Reflect.apply(localName, element, []) as string;
		if (name === 'html' || name === 'body')
			this.#written.set(
				element,
				(Reflect.apply(getAttributeNames, element, []) as string[]).length,
			);
		return startTag(this.#copy(element, true), name);
	}
	/** the holder's nodes, copied, in the parse's tree while they are, and gone after */
	#copied(): string {
		const holder = this.#holder;
		const root = Reflect.apply(documentElement, this.#parse, []) as Element;
		const open = this.#open;
		this.copyingHead = isNamed(open[open.length - 1]!, 'head');
		appendChild(root, holder);
		try {
			return this.#copy(holder, false);
		} finally {
			this.copyingHead = false;
			removeChild(root, holder);
			empty(holder);
		}
	}
	/** the nodes being copied (the holder's) are the head's children */
	copyingHead = false;
	/**
	 * What of `child`, `parent`'s last child and a text, the parse has that
	 * is not written yet, written now: the parser may still add to it (it
	 * stays in the parse), and what it adds is written after. Natively the
	 * text a piece ends with is painted before the rest comes
	 */
	#partly(child: Node, parent: Element): string {
		if (
			Reflect.apply(nodeType, child, []) !== 3 ||
			Reflect.apply(nextSibling, child, []) !== null ||
			!this.#keeps(child, parent)
		)
			return '';
		const data = Reflect.apply(nodeValue, child, []) as string;
		const from = child === this.#partial ? this.#partialLength : 0;
		if (data.length <= from) return '';
		this.#partial = child;
		this.#partialLength = data.length;
		const holder = this.#holder;
		appendChild(
			holder,
			Reflect.apply(createTextNode, this.#parse, [slice(data, from)]),
		);
		return this.#copied();
	}
	/**
	 * The attributes a later <html> or <body> tag added to the root or the
	 * body, as such a tag (the written document's parser adds them too)
	 */
	#merged(): string {
		let out = '';
		for (const [element, count] of this.#written) {
			const names = Reflect.apply(
				getAttributeNames,
				element,
				[],
			) as string[];
			if (names.length === count) continue;
			this.#written.set(element, names.length);
			const shallow = Reflect.apply(cloneNode, element, [false]) as Element;
			for (const name of names.slice(0, count))
				Reflect.apply(removeAttribute, shallow, [name]);
			out += startTag(
				this.#copy(shallow, true),
				Reflect.apply(localName, element, []) as string,
			);
		}
		return out;
	}
	/** the open element at `index` is one the parser is past */
	#closed(index: number): boolean {
		if (this.#ended) return true;
		const open = this.#open;
		// (the root and the body until the end: a later tag adds to them; an
		// open head ends where the body starts)
		for (let i = index && isNamed(open[1]!, 'head') ? 1 : 2; i <= index; i++)
			if (Reflect.apply(nextSibling, open[i], []) !== null) return true;
		return false;
	}
	/** `child` (`parent`'s first not yet written) is one the parser is done with */
	#done(child: Node, parent: Element): boolean {
		if (this.#ended) return true;
		if (!this.#keeps(child, parent)) return false;
		const next = Reflect.apply(nextSibling, child, []) as Node | null;
		const type = Reflect.apply(nodeType, child, []);
		// the parser may still add to the last node, but for an element whose
		// text is all the parser takes up to its end tag (a script's): each
		// piece of the markup ends between whole tokens, so its end tag was
		// in it. A script that ends a piece runs before the rest arrives, as
		// natively. Nothing is ever added to a comment or a void element
		if (next === null) {
			if (type === 8) return true;
			if (type !== 1) return false;
			const name = Reflect.apply(localName, child, []) as string;
			if (
				Reflect.apply(namespaceURI, child, []) === HTML &&
				isClosedTag(name)
			)
				return true;
			// An element whose last child is a text is the parser's current
			// node while it is open: whatever the parser inserted after that
			// text went into it, and nothing did. Its end tag pops it then, so
			// it is closed if the markup ended with that end tag (or with a run
			// of end tags that holds it: `</span></div>`)
			const last = Reflect.apply(lastChild, child, []) as Node | null;
			return (
				last !== null &&
				Reflect.apply(nodeType, last, []) === 3 &&
				this.#closing.includes(` ${toLower(name)} `)
			);
		}
		if (type === 1 && Reflect.apply(namespaceURI, child, []) === HTML) {
			const name = Reflect.apply(localName, child, []);
			if (name === 'head') return hasBody(this.#parse);
			if (name === 'body') return false;
		}
		// foster parenting adds to a text right before an open table
		if (
			type === 3 &&
			Reflect.apply(nodeType, next, []) === 1 &&
			isNamed(next, 'table') &&
			Reflect.apply(nextSibling, next, []) === null
		)
			return false;
		return true;
	}
	/** whether `child` may be written as a start tag before its end */
	#opens(child: Node, parent: Element): boolean {
		if (Reflect.apply(nodeType, child, []) !== 1) return false;
		if (Reflect.apply(namespaceURI, child, []) !== HTML) return false;
		const name = Reflect.apply(localName, child, []) as string;
		if (name === 'head' || !isOpenTag(name)) return false;
		return this.#keeps(child, parent);
	}
	/**
	 * Whether a body's child may be written: a <frameset> replaces a body
	 * that holds only what keeps the parser's frameset-ok flag
	 */
	#keeps(child: Node, parent: Element): boolean {
		if (this.#kept || !isNamed(parent, 'body')) return true;
		const type = Reflect.apply(nodeType, child, []);
		if (
			(type === 1 &&
				!isFramesetOk(Reflect.apply(localName, child, []) as string)) ||
			(type === 3 &&
				NON_SPACE_RE.test(Reflect.apply(nodeValue, child, []) as string))
		)
			this.#kept = true;
		else {
			// a script or white space: kept back while what follows decides
			for (
				let next = Reflect.apply(nextSibling, child, []) as Node | null;
				next !== null;
				next = Reflect.apply(nextSibling, next, []) as Node | null
			) {
				const nextType = Reflect.apply(nodeType, next, []);
				if (
					(nextType === 1 &&
						!isFramesetOk(
							Reflect.apply(localName, next, []) as string,
						)) ||
					(nextType === 3 &&
						NON_SPACE_RE.test(Reflect.apply(nodeValue, next, []) as string))
				) {
					this.#kept = true;
					break;
				}
			}
		}
		return this.#kept;
	}
}

const childElementCount = Reflect.getOwnPropertyDescriptor(
	Element.prototype,
	'childElementCount',
)!.get!;
const getElementsByTagName = Element.prototype.getElementsByTagName;
const collectionLength = Reflect.getOwnPropertyDescriptor(
	HTMLCollection.prototype,
	'length',
)!.get!;
/** an element of more than a pass's worth of elements */
function large(element: Element): boolean {
	const children = Reflect.apply(childElementCount, element, []) as number;
	if (children >= RUN) return true;
	if (children === 0) return false;
	return (
		(Reflect.apply(
			collectionLength,
			Reflect.apply(getElementsByTagName, element, ['*']),
			[],
		) as number) >
		RUN * 4
	);
}

const lastChild = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'lastChild',
)!.get!;
const deleteData = CharacterData.prototype.deleteData;
const createTextNode = Document.prototype.createTextNode;
const charCodeAt = uncurry(String.prototype.charCodeAt);
const lastIndexOf = uncurry(String.prototype.lastIndexOf);
const toLowerCase = String.prototype.toLowerCase;
const toLower = (text: string) =>
	Reflect.apply(toLowerCase, text, []) as string;

// tab, line feed, form feed, carriage return, space: the tokenizer's white space
const isSpace = (unit: number) =>
	unit === 32 || unit === 9 || unit === 10 || unit === 12 || unit === 13;

/**
 * The names of the end tags `markup` ends with, with only white space
 * between them (and after them), each between spaces, as ' span div '. A
 * piece of the markup ends between whole tokens, but `</h1>` at its end may
 * still be the end of another token (an unquoted attribute value's, a
 * doctype's): the run counts only where nothing before it can be an
 * unfinished tag, the last `<` or `>` before it a `>`. A piece of nothing
 * but end tags and white space continues the run `before` it
 */
function endTags(markup: string, before: string): string {
	let names = ' ';
	let at = markup.length;
	for (;;) {
		while (at > 0 && isSpace(charCodeAt(markup, at - 1))) at--;
		if (at === 0) return `${before}${slice(names, 1)}`;
		if (charCodeAt(markup, at - 1) !== 62) break;
		// `</name>`, white space allowed before the `>`
		let end = at - 1;
		while (end > 0 && isSpace(charCodeAt(markup, end - 1))) end--;
		let start = end;
		for (; start > 0; start--) {
			const unit = charCodeAt(markup, start - 1);
			if (isSpace(unit) || unit === 47 || unit === 62) break;
		}
		const first = charCodeAt(markup, start);
		if (
			start === end ||
			start < 2 ||
			charCodeAt(markup, start - 1) !== 47 ||
			charCodeAt(markup, start - 2) !== 60 ||
			!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))
		)
			break;
		names += `${toLower(slice(markup, start, end))} `;
		at = start - 2;
	}
	if (names === ' ') return names;
	const open = lastIndexOf(markup, '<', at - 1);
	const close = lastIndexOf(markup, '>', at - 1);
	return open > close ? ' ' : names;
}

/** an element's markup without its end tag */
const startTag = (markup: string, name: string) => {
	const start = markup.length - name.length - 3;
	return start >= 0 &&
		charCodeAt(markup, start) === 60 &&
		charCodeAt(markup, start + 1) === 47 &&
		charCodeAt(markup, markup.length - 1) === 62 &&
		markup.startsWith(name, start + 2)
		? markup.slice(0, start)
		: markup;
};

const isNamed = (node: Node, name: string) =>
	Reflect.apply(namespaceURI, node, []) === HTML &&
	Reflect.apply(localName, node, []) === name;

// the browser's own, taken when the bundle runs: the page's scripts run
// while the markup is still read
const nativeFetch = globalThis.fetch;
const responseOk = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'ok',
)!.get!;
const responseBody = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'body',
)!.get!;
const readyState = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'readyState',
)!.get!;
const NativeTextDecoder = TextDecoder;
const decode = TextDecoder.prototype.decode;
const parseJSON = JSON.parse;
const indexOf = uncurry(String.prototype.indexOf);
const slice = uncurry(String.prototype.slice);

/**
 * Read the rest of a document's markup from the worker (its MARKUP_ROUTE,
 * at `url`), handing each piece to `feed` as it comes: its markup, its
 * table of prewritten scripts and styles (or null), with the last one the
 * sizes the document's body had ([encoded, decoded]), and with a piece of
 * a head that was still coming when the shell went out what its metas
 * said (the worker's HeadTold). A read that fails ends the markup where it
 * got to, as a body the network cut short.
 */
export async function readMarkup(
	url: string,
	/** what the first piece waits for (the store's first read, Client.primeStore) */
	before: Promise<void> | undefined,
	feed: (
		markup: string,
		table: unknown,
		sizes: [number, number] | null,
		end: boolean,
		told: unknown,
	) => void,
): Promise<void> {
	// the streams' methods are taken when the read begins, as the shell's
	// document is opened, before any script of the page's: a frame that reads no
	// stream never makes their interfaces (about 4 KB of every frame's
	// heap, frame-cost)
	const getReader = globalThis.ReadableStream.prototype.getReader;
	const readChunk = globalThis.ReadableStreamDefaultReader.prototype.read;
	let ended = false;
	try {
		const response = (await Reflect.apply(nativeFetch, globalThis, [
			url,
			{ cache: 'no-store', credentials: 'omit' },
		])) as Response;
		if (!Reflect.apply(responseOk, response, []))
			throw new Error(`no markup stream (${url})`);
		const reader = Reflect.apply(
			getReader,
			Reflect.apply(responseBody, response, []),
			[],
		) as ReadableStreamDefaultReader<Uint8Array>;
		const decoder = new NativeTextDecoder();
		await before;
		let text = '';
		// the record in hand's `<length>\n` once read: until the record is
		// all there only the text's length is looked at (searching a text
		// that grows by a chunk at a time flattens it each time, quadratic
		// over a record of megabytes: 0.6 s for CNN's head)
		let line = -1;
		let length = 0;
		for (;;) {
			const chunk = (await Reflect.apply(
				readChunk,
				reader,
				[],
			)) as ReadableStreamReadResult<Uint8Array>;
			text += chunk.done
				? (Reflect.apply(decode, decoder, []) as string)
				: (Reflect.apply(decode, decoder, [chunk.value, STREAM_OPT]) as string);
			// each record is `<length>\n<JSON>`
			for (;;) {
				if (line < 0) {
					line = indexOf(text, '\n');
					if (line < 0) break;
					length = +slice(text, 0, line);
					if (!Number.isFinite(length) || length < 0)
						throw new Error(`invalid markup stream record length (${url})`);
				}
				if (text.length < line + 1 + length) break;
				// (by index: a page's Array.prototype iterator is not asked)
				const record = parseJSON(slice(text, line + 1, line + 1 + length)) as [
					string,
					unknown,
					[number, number] | null,
					unknown?,
				];
				const markup = record[0];
				const table = record[1];
				const sizes = record[2];
				text = slice(text, line + 1 + length);
				line = -1;
				ended = sizes !== null;
				feed(markup, table, sizes, ended, record.length > 3 ? record[3] : null);
				if (ended) return;
			}
			if (chunk.done) break;
		}
	} catch (error) {
		// (a document stopped, by its own window.stop() or the tab's Stop,
		// is complete and gave the read up: Chrome says nothing of that)
		if (Reflect.apply(readyState, globalThis.document, []) !== 'complete')
			console.warn('Stomp: the markup stream failed:', error);
	}
	if (!ended) feed('', null, null, true, null);
}
