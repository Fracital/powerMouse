// The procedural cosmetic filters of the lists, applied in the page
// (docs/adblock.md). The crate only parses them (`example.com##div:has-text(
// Sponsored)` comes out as a chain of operators, filters/cosmetic.rs); a
// content blocker's content script interprets them against the DOM, and so
// does this, with uBlock Origin's semantics for each operator. Everything
// that touches the DOM goes through the natives the inject took before it
// hooked anything (`Dom`), so the page's replacements are never called and
// the proxy's own hooks never run for the blocker's reads.
import type { Natives } from '../inject/dom/modules/Adblock';
import { LazyWeakSet } from '../inject/ownCollections';
import type { ProceduralFilter } from './types';

/** the DOM as the blocker reads and edits it: natives of the page's realm */
export interface Dom {
	document: Document;
	/** the real page's path and query (`:matches-path()`) */
	path: string;
	queryAll(root: Document | Element, selector: string): Element[];
	parent(element: Element): Element | null;
	closest(element: Element, selector: string): Element | null;
	text(element: Element): string;
	attributes(element: Element): [string, string][];
	hasAttrMatch?(
		element: Element,
		nameTest: (name: string) => boolean,
		valueTest: ((value: string) => boolean) | null,
	): boolean;
	computed(element: Element, pseudo: string | null, property: string): string;
	xpath(expression: string, context: Node): Element[];
	remove(element: Element): void;
	removeAttribute(element: Element, name: string): void;
	removeClass(element: Element, name: string): void;
	/** inline declarations added to the element's style */
	style(element: Element, declarations: string): void;
}

type Test = (text: string) => boolean;

const TEST_REGEX_CACHE_MAX = 256;
const testRegexCache = new Map<string, RegExp | null>();
const TEST_REGEX_RE = /^\/(.+)\/([dgimsuvy]*)$/s;

/** a filter argument as a test: `/regex/flags`, or a literal that must be contained (or equal, when `whole`) */
function testOf(arg: string, whole = false): Test {
	if (arg.length >= 2 && arg.charCodeAt(0) === 47) {
		const cached = testRegexCache.get(arg);
		if (cached !== undefined) {
			return cached ? (text) => cached.test(text) : () => false;
		}
		const regex = TEST_REGEX_RE.exec(arg);
		if (regex) {
			let compiled: RegExp | null = null;
			try {
				const rawFlags = regex[2];
				let cleanFlags = rawFlags;
				if (rawFlags.indexOf('g') !== -1 || rawFlags.indexOf('y') !== -1) {
					cleanFlags = '';
					for (let i = 0; i < rawFlags.length; i++) {
						const c = rawFlags.charCodeAt(i);
						if (c !== 103 && c !== 121) cleanFlags += rawFlags[i];
					}
				}
				compiled = new RegExp(regex[1], cleanFlags);
			} catch (error) {
				compiled = null;
			}
			if (testRegexCache.size >= TEST_REGEX_CACHE_MAX) {
				let evicted = 0;
				const batch = Math.max(1, TEST_REGEX_CACHE_MAX >> 3);
				for (const oldest of testRegexCache.keys()) {
					testRegexCache.delete(oldest);
					if (++evicted >= batch) break;
				}
			}
			testRegexCache.set(arg, compiled);
			return compiled ? (text) => compiled.test(text) : () => false;
		}
	}
	return whole ? (text) => text === arg : (text) => text.includes(arg);
}

const IMPORTANT_RE = /!\s*important\s*$/i;

const unquote = (text: string): string => {
	const len = text.length;
	if (len < 2) return text;
	const first = text.charCodeAt(0);
	return (first === 34 || first === 39) && text.charCodeAt(len - 1) === first
		? text.slice(1, -1)
		: text;
};

type Step = (nodes: Element[] | null, dom: Dom) => Element[];

/** every element under the roots (or the document) the selector names */
function select(selector: string): Step {
	// a selector that starts with a combinator is relative to each node; a
	// sibling combinator is asked of the parent, naming the node by its place
	let first = 0;
	while (first < selector.length) {
		const c = selector.charCodeAt(first);
		if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
			first++;
		} else if (c > 127) {
			const trimmed = selector.trimStart();
			first = selector.length - trimmed.length;
			break;
		} else {
			break;
		}
	}
	const c0 = first < selector.length ? selector.charCodeAt(first) : 0;
	const sibling = c0 === 43 || c0 === 126;
	const relative = sibling || c0 === 62;
	return (nodes, dom) => {
		if (nodes === null) return dom.queryAll(dom.document, selector);
		const len = nodes.length;
		if (len === 0) return [];
		if (len === 1) {
			const node = nodes[0]!;
			try {
				if (sibling) {
					const parent = dom.parent(node);
					if (!parent) return [];
					const place = dom.queryAll(parent, ':scope > *').indexOf(node) + 1;
					return dom.queryAll(
						parent,
						`:scope > :nth-child(${place}) ${selector}`,
					);
				}
				return dom.queryAll(node, relative ? `:scope ${selector}` : selector);
			} catch (error) {
				// not a selector this browser takes
				return [];
			}
		}
		const out = new Set<Element>();
		for (let i = 0; i < len; i++) {
			const node = nodes[i]!;
			try {
				let found: Element[];
				if (sibling) {
					const parent = dom.parent(node);
					if (!parent) continue;
					const place = dom.queryAll(parent, ':scope > *').indexOf(node) + 1;
					found = dom.queryAll(
						parent,
						`:scope > :nth-child(${place}) ${selector}`,
					);
				} else
					found = dom.queryAll(
						node,
						relative ? `:scope ${selector}` : selector,
					);
				for (let j = 0; j < found.length; j++) out.add(found[j]!);
			} catch (error) {
				// not a selector this browser takes
			}
		}
		return [...out];
	};
}

const filtering =
	(keep: (element: Element, dom: Dom) => boolean): Step =>
	(nodes, dom) =>
		(nodes ?? dom.queryAll(dom.document, '*')).filter((element) => {
			try {
				return keep(element, dom);
			} catch (error) {
				return false;
			}
		});

function matchesCss(arg: string, pseudo: string | null): Step {
	const colon = arg.indexOf(':');
	if (colon === -1) return () => [];
	const property = arg.slice(0, colon).trim();
	const test = testOf(arg.slice(colon + 1).trim(), true);
	return filtering((element, dom) =>
		test(dom.computed(element, pseudo, property)),
	);
}

function matchesAttr(arg: string): Step {
	// `name`, `name=value`, either side quoted or a /regex/
	const split = /^((?:"[^"]*"|'[^']*'|\/.+?\/[a-z]*|[^=])+?)(?:=(.*))?$/s.exec(
		arg.trim(),
	);
	if (!split) return () => [];
	const name = testOf(unquote(split[1].trim()), true);
	const value =
		split[2] === undefined ? null : testOf(unquote(split[2].trim()), true);
	return filtering((element, dom) => {
		if (dom.hasAttrMatch) return dom.hasAttrMatch(element, name, value);
		const attrs = dom.attributes(element);
		for (let i = 0; i < attrs.length; i++) {
			const [attribute, text] = attrs[i]!;
			if (name(attribute) && (value === null || value(text))) return true;
		}
		return false;
	});
}

function upward(arg: string): Step {
	let levels: number | null = null;
	{
		let a = 0;
		let b = arg.length;
		let nonAscii = false;
		while (a < b) {
			const c = arg.charCodeAt(a);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
				a++;
			else if (c > 127) {
				nonAscii = true;
				break;
			} else break;
		}
		if (!nonAscii) {
			while (b > a) {
				const c = arg.charCodeAt(b - 1);
				if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11)
					b--;
				else if (c > 127) {
					nonAscii = true;
					break;
				} else break;
			}
		}
		if (nonAscii) {
			const trimmed = arg.trim();
			levels = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
		} else if (a < b) {
			let n = 0;
			let ok = true;
			for (let i = a; i < b; i++) {
				const d = arg.charCodeAt(i) - 48;
				if (d < 0 || d > 9) {
					ok = false;
					break;
				}
				n = n * 10 + d;
			}
			if (ok) levels = n;
		}
	}
	const find = (node: Element, dom: Dom): Element | null => {
		if (levels !== null) {
			let found: Element | null = node;
			for (let i = 0; i < levels && found; i++) found = dom.parent(found);
			return found;
		}
		const parent = dom.parent(node);
		try {
			return parent ? dom.closest(parent, arg) : null;
		} catch (error) {
			return null;
		}
	};
	return (nodes, dom) => {
		if (!nodes || nodes.length === 0) return [];
		if (nodes.length === 1) {
			const found = find(nodes[0], dom);
			return found ? [found] : [];
		}
		const out = new Set<Element>();
		for (let i = 0; i < nodes.length; i++) {
			const found = find(nodes[i], dom);
			if (found) out.add(found);
		}
		return [...out];
	};
}

function stepOf(type: string, arg: string): Step | null {
	switch (type) {
		case 'css-selector':
			return select(arg);
		case 'has-text': {
			const test = testOf(arg);
			return filtering((element, dom) => test(dom.text(element)));
		}
		case 'min-text-length': {
			const least = Number(arg);
			return filtering((element, dom) => dom.text(element).length >= least);
		}
		case 'matches-attr':
			return matchesAttr(arg);
		case 'matches-css':
			return matchesCss(arg, null);
		case 'matches-css-before':
			return matchesCss(arg, '::before');
		case 'matches-css-after':
			return matchesCss(arg, '::after');
		case 'matches-path': {
			const test = testOf(arg);
			return (nodes, dom) =>
				test(dom.path) ? (nodes ?? dom.queryAll(dom.document, '*')) : [];
		}
		case 'upward':
			return upward(arg);
		case 'xpath':
			return (nodes, dom) => {
				const out = new Set<Element>();
				for (const node of nodes ?? [dom.document.documentElement])
					try {
						if (node) for (const found of dom.xpath(arg, node)) out.add(found);
					} catch (error) {
						// not an expression this browser takes
					}
				return [...out];
			};
		default:
			return null;
	}
}

/** a filter ready to run: the elements it names now, and what is done to each */
export interface CompiledFilter {
	/** a plain selector with a style: a rule of the blocker's stylesheet, no DOM work */
	css?: string;
	matches(dom: Dom): Element[];
	/** the filter's action on a matched element (nothing for a filter that hides) */
	act(element: Element, dom: Dom): void;
	/** matched elements are hidden by the caller (no action of the filter's own) */
	hides: boolean;
}

/** the crate's JSON for one procedural or action filter, compiled; null for one this interpreter does not know */
export function compileFilter(json: string): CompiledFilter | null {
	let filter: ProceduralFilter;
	try {
		filter = JSON.parse(json) as ProceduralFilter;
	} catch (error) {
		return null;
	}
	if (
		!filter ||
		typeof filter !== 'object' ||
		!Array.isArray(filter.selector) ||
		!filter.selector.length
	)
		return null;
	const steps: Step[] = [];
	for (const part of filter.selector) {
		const step = stepOf(part.type, String(part.arg ?? ''));
		if (!step) return null;
		steps.push(step);
	}
	const action = filter.action;
	const plain =
		filter.selector.length === 1 && filter.selector[0].type === 'css-selector'
			? filter.selector[0].arg
			: null;
	const compiled: CompiledFilter = {
		hides: !action,
		matches(dom) {
			let nodes: Element[] | null = null;
			for (const step of steps) {
				nodes = step(nodes, dom);
				if (!nodes.length) return nodes;
			}
			return nodes ?? [];
		},
		act(element, dom) {
			if (!action) return;
			switch (action.type) {
				case 'remove':
					dom.remove(element);
					break;
				case 'style':
					dom.style(element, action.arg ?? '');
					break;
				case 'remove-attr':
					dom.removeAttribute(element, action.arg ?? '');
					break;
				case 'remove-class':
					dom.removeClass(element, action.arg ?? '');
					break;
			}
		},
	};
	if (plain !== null && action?.type === 'style') {
		compiled.css = `${plain}{${action.arg ?? ''}}`;
	}
	return compiled;
}

/** XPathResult.ORDERED_NODE_SNAPSHOT_TYPE */
const SNAPSHOT = 7;

/**
 * What runs a document's procedural filters (the inject's Adblock module,
 * made with them, a deferred part as `compileFilter` is): every match is
 * hidden (inline, the only way to name one element) or given the filter's
 * action, once. The DOM is read with the natives the module took at load.
 */
export function proceduralRunner(
	natives: Natives,
	global: typeof globalThis,
	document: Document,
	path: string,
	filters: CompiledFilter[],
	queryAll: Dom['queryAll'],
): () => void {
	const attribute = (element: Element, name: string): string | null =>
		Reflect.apply(natives.getAttribute, element, [name]) as string | null;
	const declare = (element: Element, declarations: string) => {
		const style = natives.styleOf(element);
		if (!style) return;
		const len = declarations.length;
		let start = 0;
		while (start <= len) {
			const semi = declarations.indexOf(';', start);
			const end = semi === -1 ? len : semi;
			const colon = declarations.indexOf(':', start);
			if (colon !== -1 && colon < end) {
				let rawVal = declarations.slice(colon + 1, end);
				let important = false;
				if (rawVal.includes('!')) {
					const match = IMPORTANT_RE.exec(rawVal);
					if (match) {
						important = true;
						rawVal = rawVal.slice(0, match.index);
					}
				}
				Reflect.apply(natives.setProperty, style, [
					declarations.slice(start, colon).trim(),
					rawVal.trim(),
					important ? 'important' : '',
				]);
			}
			if (semi === -1) break;
			start = semi + 1;
		}
	};
	let csPassActive = false;
	let csPassCache: Map<Element, CSSStyleDeclaration> | null = null;
	const dom: Dom = {
		document,
		path,
		queryAll,
		parent: (element) =>
			Reflect.apply(natives.parentElement, element, []) as Element | null,
		closest: (element, selector) =>
			Reflect.apply(natives.closest, element, [selector]) as Element | null,
		text: (element) =>
			(Reflect.apply(natives.textContent, element, []) as string | null) ?? '',
		attributes: (element) =>
			(Reflect.apply(natives.getAttributeNames, element, []) as string[]).map(
				(name) => [name, attribute(element, name) ?? ''],
			),
		hasAttrMatch: (element, nameTest, valueTest) => {
			const names = Reflect.apply(
				natives.getAttributeNames,
				element,
				[],
			) as string[];
			for (let i = 0; i < names.length; i++) {
				const attrName = names[i]!;
				if (!nameTest(attrName)) continue;
				if (valueTest === null || valueTest(attribute(element, attrName) ?? ''))
					return true;
			}
			return false;
		},
		computed: (element, pseudo, property) => {
			if (!pseudo && csPassActive) {
				let cache = csPassCache;
				if (!cache) {
					cache = new Map();
					csPassCache = cache;
				}
				let cs = cache.get(element);
				if (!cs) {
					cs = Reflect.apply(natives.getComputedStyle, global, [
						element,
						null,
					]) as CSSStyleDeclaration;
					cache.set(element, cs);
				}
				return Reflect.apply(natives.getPropertyValue, cs, [
					property,
				]) as string;
			}
			return Reflect.apply(
				natives.getPropertyValue,
				Reflect.apply(natives.getComputedStyle, global, [element, pseudo]),
				[property],
			) as string;
		},
		xpath: (expression, context) => {
			const result = Reflect.apply(natives.evaluate, document, [
				expression,
				context,
				null,
				SNAPSHOT,
				null,
			]);
			const out: Element[] = [];
			const length = Reflect.apply(
				natives.snapshotLength,
				result,
				[],
			) as number;
			for (let i = 0; i < length; i++) {
				const found = Reflect.apply(natives.snapshotItem, result, [i]) as Node;
				if (Reflect.apply(natives.nodeType, found, []) === 1)
					out.push(found as Element);
			}
			return out;
		},
		remove: (element) => Reflect.apply(natives.remove, element, []),
		removeAttribute: (element, name) =>
			Reflect.apply(natives.removeAttribute, element, [name]),
		removeClass: (element, name) => {
			const classes = attribute(element, 'class');
			if (classes === null || !classes.includes(name)) return;
			if (classes === name) {
				Reflect.apply(natives.setAttribute, element, ['class', '']);
				return;
			}
			const len = classes.length;
			let changed = false;
			let out = '';
			let i = 0;
			while (i < len) {
				let c = classes.charCodeAt(i);
				while (
					i < len &&
					(c === 32 || c === 9 || c === 10 || c === 13 || c === 12)
				) {
					c = classes.charCodeAt(++i);
				}
				if (i >= len) break;
				const start = i;
				while (
					i < len &&
					c !== 32 &&
					c !== 9 &&
					c !== 10 &&
					c !== 13 &&
					c !== 12
				) {
					if (c > 127) {
						// Fall back to regex splitting for non-ASCII whitespace parity.
						const parts = classes.split(/\s+/);
						let fbChanged = false;
						let fbOut = '';
						for (let j = 0; j < parts.length; j++) {
							const token = parts[j];
							if (token === name) {
								fbChanged = true;
								continue;
							}
							fbOut = fbOut ? `${fbOut} ${token}` : token;
						}
						if (fbChanged) {
							Reflect.apply(natives.setAttribute, element, ['class', fbOut]);
						}
						return;
					}
					c = classes.charCodeAt(++i);
				}
				const token = classes.slice(start, i);
				if (token === name) {
					changed = true;
					continue;
				}
				out = out ? `${out} ${token}` : token;
			}
			if (changed) Reflect.apply(natives.setAttribute, element, ['class', out]);
		},
		style: declare,
	};
	const handled = new LazyWeakSet<Element>();
	return () => {
		// Two-phase read-then-write pass: collect all matches with a shared
		// getComputedStyle cache (allocated lazily on the first non-pseudo
		// lookup) before applying any DOM/style mutations so multiple
		// procedural filters do not thrash layout.
		csPassActive = true;
		csPassCache = null;
		const pending: { filter: CompiledFilter; element: Element }[] = [];
		try {
			for (const filter of filters) {
				let matched: Element[];
				try {
					matched = filter.matches(dom);
				} catch (error) {
					continue;
				}
				for (const element of matched) {
					if (handled.has(element)) continue;
					handled.add(element);
					pending.push({ filter, element });
				}
			}
		} finally {
			csPassActive = false;
			csPassCache = null;
		}
		for (let i = 0; i < pending.length; i++) {
			const { filter, element } = pending[i]!;
			try {
				if (filter.hides) declare(element, 'display: none !important');
				else filter.act(element, dom);
			} catch (error) {
				// an element the page took away meanwhile
			}
		}
	};
}
