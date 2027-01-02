// The copies a document no service worker controls makes of its loads
// (./modules/DOMAttributes.ts): an about:blank frame or popup the page
// built, a document it opened, a blob: document. Chrome hands none of them
// to the page's worker, so a load there is fetched through the proxy and
// the element gets a blob: URL of the copy, written underneath the hooks.
// A deferred part of the document bundle (../deferred.ts), made at the
// first load such a document copies; a controlled document never makes it.
// The natives are taken by the module at load and handed over. Without the
// part a load keeps its routed value (which fails as a failed copy does)
// and a style's or a sheet's loads are not copied.
import { proxyBlobURL } from '../../routeURL';
import {
	LOAD_HEADER,
	OPAQUE_COPY_HEADER,
	SEALER_ROUTE,
	SYNC_RELAY_ROUTE,
} from '../../transport/messages';
import { fastCanonicalOrigin } from '../../urlShape';
import { opaqueCopy, opaqueMarked } from '../modules/Fetch';
import { usePrototype } from '../modules/Proxy';
import { scopePrefix, unrouteURL } from '../modules/Unroute';
import { LazyWeakMap, LazyWeakSet } from '../ownCollections';
import { blobLoads, opaqueCopies } from './blobLoads';
import type DocumentClient from './Client';
import type { StyleElement } from './Client';
import { deferred } from './deferred';
import type { DeferredParts } from './deferredParts';
import { loadFetch, loadSource } from './loadGrants';
import { CustomElement, nativeElement } from './modules/DOMHooks';
import { hookWrite } from './modules/MutationObserver';
import { sealedURL } from './sealedCopies';
import type { SealerNatives } from './sealerNatives';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const EMPTY: [] = [];
const ONCE = { once: true } as const;
const ONCE_CAPTURE = { once: true, capture: true } as const;
const noop = () => {};
const IMG_TAG: [string] = ['img'];
const LOAD_ERROR = ['load', 'error'] as const;
const EMPTY_FRAGMENT = [''];
const STYLE_ATTR = ['style'];
const isWsCode = (code: number): boolean =>
	code === 32 ||
	code === 9 ||
	code === 10 ||
	code === 13 ||
	code === 12 ||
	code === 11 ||
	(code >= 128 && /\s/.test(String.fromCharCode(code)));
const hexNib = (c: number): number =>
	c >= 48 && c <= 57 ? c - 48 : (c |= 32) >= 97 && c <= 102 ? c - 87 : -1;
const BLOB_URL_RE = /blob:[^"'\s)#]+/g;
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const REGEX_ESCAPE_TEST_RE = /[.*+?^${}()|[\]\\]/;
function isAsciiModuleType(raw: string): boolean {
	if (raw === 'module') return true;
	let s = 0;
	let e = raw.length;
	if (e < 6) return false;
	while (
		s < e &&
		(raw.charCodeAt(s) === 32 ||
			(raw.charCodeAt(s) >= 9 && raw.charCodeAt(s) <= 13))
	)
		s++;
	while (
		e > s &&
		(raw.charCodeAt(e - 1) === 32 ||
			(raw.charCodeAt(e - 1) >= 9 && raw.charCodeAt(e - 1) <= 13))
	)
		e--;
	if (
		(s < raw.length && raw.charCodeAt(s) > 127) ||
		(e > 0 && raw.charCodeAt(e - 1) > 127)
	) {
		return raw.trim().toLowerCase() === 'module';
	}
	if (e - s !== 6) return false;
	return (
		(raw.charCodeAt(s) | 32) === 109 &&
		(raw.charCodeAt(s + 1) | 32) === 111 &&
		(raw.charCodeAt(s + 2) | 32) === 100 &&
		(raw.charCodeAt(s + 3) | 32) === 117 &&
		(raw.charCodeAt(s + 4) | 32) === 108 &&
		(raw.charCodeAt(s + 5) | 32) === 101
	);
}

const WS_SPLIT_RE = /\s+/;
const CSS_MIME_RE = /^\s*text\/css/i;
const PRELOAD_AS: Record<string, true> = {
	__proto__: null,
	image: true,
	script: true,
	style: true,
	audio: true,
	video: true,
	track: true,
} as unknown as Record<string, true>;

/** DOMAttributes' placeLoad, which a copy that failed once calls again */
type PlaceLoad = (
	element: CustomElement,
	attribute: string,
	routed: string,
	urls?: { routed: string; page: string }[] | null,
	compose?: (copies: string[]) => string,
	retried?: boolean,
) => void;

/** the natives DOMAttributes takes at load, before the page or a later hook could replace them */
export interface CopyNatives {
	createObjectURL: typeof URL.createObjectURL;
	revokeObjectURL: typeof URL.revokeObjectURL;
	createElement: Document['createElement'];
	isConnected: () => boolean;
	nativeDeclaration: {
		setProperty: CSSStyleDeclaration['setProperty'];
		getPropertyValue: CSSStyleDeclaration['getPropertyValue'];
		getPropertyPriority: CSSStyleDeclaration['getPropertyPriority'];
		item: CSSStyleDeclaration['item'];
		length: () => number;
	};
	stopImmediate: Event['stopImmediatePropagation'];
	nativeQuery: Document['querySelector'];
	scriptAsync: (() => boolean) | undefined;
	ruleText: () => string;
	nativeRules: {
		sheet: {
			insert: CSSStyleSheet['insertRule'];
			delete: CSSStyleSheet['deleteRule'];
		};
		group: {
			insert: CSSGroupingRule['insertRule'];
			delete: CSSGroupingRule['deleteRule'];
		};
	};
	ruleStyle: () => CSSStyleDeclaration;
	keyframeStyle: (() => CSSStyleDeclaration) | undefined;
	ownerNode: () => unknown;
}

export interface CopyContext {
	moduleClient: DocumentClient;
	realm: typeof globalThis;
	NativeBlob: typeof Blob;
	uncontrolled: () => boolean;
	isRoute: (value: string) => boolean;
	placeLoad: PlaceLoad;
	/** what a sealed copy's URL is made with (./sealerNatives.ts) */
	sealerNatives: SealerNatives;
	/** how the CSSOM pass of each <style> marks a rule it need not redo (DOMAttributes keeps it: it is set whether or not the document is uncontrolled) */
	sheetMarks: WeakMap<StyleElement, (rule: CSSRule) => void>;
	natives: CopyNatives;
}

export function uncontrolledCopies(ctx: CopyContext) {
	const {
		moduleClient,
		realm,
		NativeBlob,
		uncontrolled,
		isRoute,
		placeLoad,
		sealerNatives,
		sheetMarks,
		natives: {
			createObjectURL,
			revokeObjectURL,
			createElement,
			isConnected,
			nativeDeclaration,
			stopImmediate,
			nativeQuery,
			scriptAsync,
			ruleText,
			nativeRules,
			ruleStyle,
			keyframeStyle,
			ownerNode,
		},
	} = ctx;
	// per element and attribute: the routed value the copy is for, and its
	// blob: URL once it is in (a hook that runs again for the same value
	// keeps the copy)
	/**
	 * One value's copies: the routed value, what was set, the blobs made.
	 * `kept` are the images that hold a sealed copy's cache entry
	 * (sealedCopies.ts), `sound` whether every one of them loaded, `live`
	 * the copies of another origin's scripts and stylesheets, whose URLs
	 * are revoked as soon as their loads have them (endLive)
	 */
	type Copy = {
		routed: string;
		url?: string;
		made: string[];
		kept?: object[];
		sound?: boolean;
		live?: string[];
		retried?: boolean;
	};
	/** an image the inject keeps, loading `url` in this document; whether it loaded */
	const keep = (url: string, state: Copy): Promise<boolean> =>
		new Promise((resolve) => {
			try {
				const keeper = Reflect.apply(
					createElement,
					realm.document,
					IMG_TAG,
				) as HTMLImageElement;
				for (const type of LOAD_ERROR)
					nativeElement.addEventListener.call(
						keeper,
						type,
						() => resolve(type === 'load'),
						ONCE,
					);
				nativeElement.setAttribute.call(keeper, 'src', url);
				(state.kept ??= []).push(keeper);
			} catch (error) {
				resolve(false);
			}
		});
	/**
	 * The URL of a copy the page may not read (another origin's no-cors
	 * load), which is to be shown as an image: one nothing can fetch,
	 * answered from the memory cache an image the inject keeps holds
	 * (sealedCopies.ts). Bytes that are no image name nothing at all, as
	 * the load fails natively. Without a worker to make it in, the URL is
	 * this realm's: revoked at once when the bytes are no image.
	 */
	const sealed = async (
		body: Blob,
		state: Copy,
		fragments: string[],
	): Promise<string> => {
		let primed = false;
		// the memory cache keeps a blob: URL's fragment in its key: one
		// kept image for each form the value names the copy by
		const dead = await sealedURL(
			sealerNatives,
			body,
			async (url) => {
				primed = (
					await Promise.all(
						(fragments.length ? fragments : EMPTY_FRAGMENT).map((fragment) =>
							keep(url + fragment, state),
						),
					)
				).every((loaded) => loaded);
				return true;
			},
			`${fastCanonicalOrigin(scopePrefix(moduleClient)) ?? new URL(scopePrefix(moduleClient)).origin}${moduleClient.directory}${SEALER_ROUTE}`,
			{
				worker: moduleClient.browserRefuses('worker-src', 'blob:'),
				fetch: moduleClient.browserRefuses('connect-src', 'blob:'),
			},
		);
		if (dead !== null) {
			if (state.sound !== false) state.sound = primed;
			return dead;
		}
		const url = proxyBlobURL(
			Reflect.apply(createObjectURL, realm.URL, [body]) as string,
		);
		if (!(await keep(url, state)))
			Reflect.apply(revokeObjectURL, realm.URL, [url]);
		return url;
	};
	/**
	 * The copies of another origin's scripts and stylesheets a value shows
	 * (`state.live`) are let go as soon as their loads have them: a load
	 * resolves its blob: URL when it starts, so the URL of `placed`, set
	 * on an element in the document, is revoked at once (measured in
	 * plain Chrome 152 and 156 for classic, async, deferred and module
	 * scripts and for stylesheets, forty at a time); the rest (an element
	 * not in the document yet, the imports of a stylesheet) when `owner`
	 * has loaded or failed, or after half a minute.
	 */
	const endLive = (owner: object, state: Copy, placed?: string) => {
		let live = state.live;
		if (!live?.length) return;
		state.live = undefined;
		const revoke = (urls: string[]) => {
			for (const url of urls) Reflect.apply(revokeObjectURL, realm.URL, [url]);
		};
		if (
			placed !== undefined &&
			live.includes(placed) &&
			Reflect.apply(isConnected, owner, [])
		) {
			revoke([placed]);
			const idx = live.indexOf(placed);
			if (idx !== -1) {
				const next: string[] = [];
				for (let i = 0; i < live.length; i++) {
					if (live[i] !== placed) next.push(live[i]);
				}
				live = next;
			}
			if (!live.length) return;
		}
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			clearTimeout(timer);
			revoke(live);
		};
		try {
			for (const type of LOAD_ERROR)
				nativeElement.addEventListener.call(owner as Element, type, end, ONCE);
		} catch (error) {
			// no element (a constructed sheet): the timer alone
		}
		const timer = setTimeout(end, 30_000);
	};
	const copies = new LazyWeakMap<object, Map<string, Copy>>();
	let cachedFull = '';
	let cachedPattern: RegExp | null = null;
	// a route inside a url(): the worker's rewritten CSS writes them whole,
	// then the marker that keeps the page's token
	const routePattern = () => {
		const full = scopePrefix(moduleClient);
		if (full === cachedFull && cachedPattern) {
			cachedPattern.lastIndex = 0;
			return cachedPattern;
		}
		const escapedFull = REGEX_ESCAPE_TEST_RE.test(full)
			? full.replace(REGEX_ESCAPE_RE, '\\$&')
			: full;
		let pathOnly = '';
		try {
			const schemeEnd = full.indexOf('://');
			const pathStart = schemeEnd >= 0 ? full.indexOf('/', schemeEnd + 3) : -1;
			const pathname =
				pathStart >= 0 &&
				full.indexOf('?', pathStart) === -1 &&
				full.indexOf('#', pathStart) === -1 &&
				full.indexOf('/.', pathStart) === -1
					? full.slice(pathStart)
					: new URL(full).pathname;
			if (pathname && pathname.startsWith('/')) {
				pathOnly = `|${REGEX_ESCAPE_TEST_RE.test(pathname) ? pathname.replace(REGEX_ESCAPE_RE, '\\$&') : pathname}`;
			}
		} catch {
			// ignore
		}
		const re = new RegExp(
			`(url\\(\\s*["']?|@import\\s+["'])((?:${escapedFull}${pathOnly})[^"'\\s)#]*)`,
			'gi',
		);
		cachedFull = full;
		cachedPattern = re;
		return re;
	};
	/**
	 * What the url() that starts at `index` of `text` names, as the
	 * browser's tokenizer reads it: quoted or not, its escapes undone
	 * (CSS Syntax, consume a url token and consume an escaped code point).
	 * Null when it does not end.
	 */
	const cssURLAt = (text: string, index: number): string | null => {
		const len = text.length;
		let at = index + 4;
		while (at < len && isWsCode(text.charCodeAt(at))) at++;
		const qCode = at < len ? text.charCodeAt(at) : 0;
		const quote = qCode === 34 || qCode === 39 ? (at++, qCode) : 0;
		let named = '';
		let segStart = at;
		for (; at < len; at++) {
			const code = text.charCodeAt(at);
			if (quote ? code === quote : code === 41 || isWsCode(code)) {
				return named
					? named + text.slice(segStart, at)
					: text.slice(segStart, at);
			}
			if (code !== 92) continue;
			named += text.slice(segStart, at);
			let cp = 0;
			let hexLen = 0;
			const maxHex = len - at - 1 < 6 ? len - at - 1 : 6;
			while (hexLen < maxHex) {
				const nib = hexNib(text.charCodeAt(at + 1 + hexLen));
				if (nib < 0) break;
				cp = (cp << 4) | nib;
				hexLen++;
			}
			if (hexLen > 0) {
				named +=
					cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
						? String.fromCodePoint(cp)
						: '\ufffd';
				at += hexLen;
				if (at + 1 < len && isWsCode(text.charCodeAt(at + 1))) {
					at +=
						text.charCodeAt(at + 1) === 13 &&
						at + 2 < len &&
						text.charCodeAt(at + 2) === 10
							? 2
							: 1;
				}
			} else if (at + 1 < len) {
				named += text[++at];
			}
			segStart = at + 1;
		}
		return null;
	};
	const hasRoute = (text: string) => routePattern().test(text);
	const withCopies = (text: string, copied: Map<string, string>) =>
		text.replace(
			routePattern(),
			(match, open: string, target: string) =>
				`${open}${copied.get(target) ?? target}`,
		);
	/** the copies the inject made that `text` shows */
	const blobsIn = (text: string) => {
		if (!text.includes('blob:')) return null;
		let found: Set<string> | null = null;
		BLOB_URL_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = BLOB_URL_RE.exec(text)) !== null)
			if (blobLoads.has(match[0])) (found ??= new Set()).add(match[0]);
		return found;
	};
	/** copies of every route in `text`, by route (a failed one is left out) */
	const copiesOf = async (text: string, state: Copy, depth: number) => {
		const copied = new Map<string, string>();
		// each route as the load where it first appears, and what follows
		// it in each url() that names it (the marker that keeps the page's
		// token): the copy's URL is named with the same
		const kinds = new Map<string, string>();
		const fragments = new Map<string, Set<string>>();
		const targets: string[] = [];
		const routeRe = routePattern();
		routeRe.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = routeRe.exec(text)) !== null) {
			const target = match[2];
			if (!kinds.has(target)) {
				kinds.set(target, cssLoadKind(text, match.index ?? 0, target));
				targets.push(target);
			}
			const named = cssURLAt(text, match.index ?? 0);
			let set = fragments.get(target);
			if (!set) {
				set = new Set();
				fragments.set(target, set);
			}
			if (named?.startsWith(target)) set.add(named.slice(target.length));
		}
		await Promise.allSettled(
			targets.map(async (target) => {
				const load = kinds.get(target) ?? null;
				const page = unrouteURL(moduleClient, target) ?? target;
				const copy = () => {
					const set = fragments.get(target);
					return copyOf(
						target,
						page,
						state,
						depth,
						load,
						set && set.size > 0 ? Array.from(set) : [],
					);
				};
				// a font face's source is copied when the browser needs it
				copied.set(
					target,
					(load === 'font cors' && lazyFont(target, page, copy)) ||
						(await copy()),
				);
			}),
		);
		return copied;
	};
	// the part that makes them (./lazyFonts.ts), with what it puts a face
	// back with
	let sentinels: ReturnType<DeferredParts['lazyFonts']> | undefined;
	const lazyFont = (
		...args: Parameters<ReturnType<DeferredParts['lazyFonts']>>
	) => {
		try {
			return (sentinels ??= deferred('lazyFonts')(moduleClient, {
				textOf,
				rules: nativeRules,
				marks: sheetMarks,
			}))(...args);
		} catch (error) {
			// no part: copied at once
			return null;
		}
	};
	/**
	 * A copied stylesheet's text with its own loads copied too: every route
	 * in a url() (an @import, a background, a font) becomes the blob: URL
	 * of its copy, the page's token kept after the marker for readbacks. An
	 * import's copy is a stylesheet again, copied the same way, `depth`
	 * levels at most (a cycle ends there). A route whose copy failed stays,
	 * and fails as it would have.
	 */
	const copyCSS = async (
		text: string,
		state: Copy,
		depth: number,
	): Promise<string> =>
		depth <= 0
			? text
			: withCopies(text, await copiesOf(text, state, depth - 1));
	// the latest pass per owner and key: an earlier one that ends later
	// gives way
	const passes = new LazyWeakMap<object, Map<string, number>>();
	let passCount = 0;
	/**
	 * The CSS `owner` shows under `key` (its inline style, a <style>'s
	 * sheet), its routes copied and written back by `write`. The copies it
	 * shows afterwards are its own: an earlier pass's still shown move over
	 * to this one, the rest are released.
	 */
	const copyOwned = (
		owner: object,
		key: string,
		read: () => string,
		write: (copied: Map<string, string>) => void,
	) => {
		if (!uncontrolled()) return;
		let perOwner = copies.get(owner);
		if (!perOwner) {
			perOwner = new Map();
			copies.set(owner, perOwner);
		}
		let ownerPasses = passes.get(owner);
		if (!ownerPasses) {
			ownerPasses = new Map();
			passes.set(owner, ownerPasses);
		}
		const pass = ++passCount;
		ownerPasses.set(key, pass);
		const state: Copy = { routed: key, made: [] };
		const settle = (currentText?: string) => {
			const previous = perOwner.get(key);
			if (previous) {
				const shown = previous.made.length
					? blobsIn(currentText ?? read())
					: null;
				for (const url of previous.made.splice(0))
					if (shown?.has(url)) state.made.push(url);
					else {
						blobLoads.delete(url);
						opaqueCopies.delete(url);
						Reflect.apply(revokeObjectURL, realm.URL, [url]);
					}
				// the images that hold the copies still shown stay with them
				if (previous.kept?.length && state.made.length) {
					const kept = (state.kept ??= []);
					for (let i = 0; i < previous.kept.length; i++)
						kept.push(previous.kept[i]);
				}
				previous.kept = undefined;
			}
			perOwner.set(key, state);
			endLive(owner, state);
		};
		const text = read();
		if (!hasRoute(text)) {
			settle(text);
			return;
		}
		copiesOf(text, state, 4).then((copied) => {
			if (ownerPasses.get(key) !== pass) {
				release(state);
				return;
			}
			write(copied);
			settle();
		});
	};
	/** every property of `declaration` that names routes, set to their copies */
	const putCopies = (
		declaration: CSSStyleDeclaration,
		copied: Map<string, string>,
	) => {
		const call = (method: Function, args: unknown[]) =>
			Reflect.apply(method, declaration, args);
		const length = call(nativeDeclaration.length, EMPTY) as number;
		for (let i = 0; i < length; i++) {
			const name = call(nativeDeclaration.item, [i]) as string;
			const value = call(nativeDeclaration.getPropertyValue, [name]) as string;
			if (!hasRoute(value)) continue;
			call(nativeDeclaration.setProperty, [
				name,
				withCopies(value, copied),
				call(nativeDeclaration.getPropertyPriority, [name]),
			]);
		}
	};
	/**
	 * What an element's load is to the browser, `<destination> <mode>` as
	 * its Sec-Fetch-Dest and Sec-Fetch-Mode (LOAD_HEADER): the copy is a
	 * fetch, and goes out as the load it stands for. Null for anything the
	 * worker would not take (a frame, an embed)
	 */
	const loadKind = (element: Element, attribute: string): string | null => {
		const mode = (owner: Element | null) =>
			owner?.hasAttribute('crossorigin') ? 'cors' : 'no-cors';
		const name = element.localName;
		if (element.namespaceURI === SVG_NAMESPACE)
			return name === 'image' || name === 'feImage'
				? 'image no-cors'
				: name === 'script'
					? 'script no-cors'
					: // an external <use> document: Chrome's request is an
						// image's of the document's origin only (Chrome 157,
						// blank-load-metadata)
						name === 'use'
						? 'image same-origin'
						: null;
		switch (name) {
			case 'img':
				return `image ${mode(element)}`;
			case 'input':
				return attribute === 'src' ? 'image no-cors' : null;
			case 'source': {
				const parent = element.parentElement;
				if (parent?.localName === 'picture')
					return `image ${mode(parent.querySelector('img'))}`;
				if (parent?.localName === 'video' || parent?.localName === 'audio')
					return `${parent.localName} ${mode(parent)}`;
				return null;
			}
			case 'script': {
				const rawType = element.getAttribute('type');
				return rawType !== null && isAsciiModuleType(rawType)
					? 'script cors'
					: `script ${mode(element)}`;
			}
			case 'link': {
				const rawRel = element.getAttribute('rel') ?? '';
				let relKind = 0;
				let i = 0;
				let flags = 0;
				const len = rawRel.length;
				while (i < len) {
					let c = rawRel.charCodeAt(i);
					if (c > 127) {
						const rel = rawRel.toLowerCase().split(WS_SPLIT_RE);
						flags = rel.includes('stylesheet')
							? 1
							: rel.includes('modulepreload')
								? 2
								: rel.includes('preload')
									? 4
									: 0;
						relKind = flags;
						break;
					}
					if (
						c === 32 ||
						c === 9 ||
						c === 10 ||
						c === 13 ||
						c === 12 ||
						c === 11
					) {
						i++;
						continue;
					}
					const start = i;
					while (i < len) {
						c = rawRel.charCodeAt(i);
						if (c > 127) break;
						if (
							c === 32 ||
							c === 9 ||
							c === 10 ||
							c === 13 ||
							c === 12 ||
							c === 11
						)
							break;
						i++;
					}
					if (i < len && rawRel.charCodeAt(i) > 127) {
						const rel = rawRel.toLowerCase().split(WS_SPLIT_RE);
						relKind = rel.includes('stylesheet')
							? 1
							: rel.includes('modulepreload')
								? 2
								: rel.includes('preload')
									? 4
									: 0;
						flags = relKind;
						break;
					}
					const tlen = i - start;
					if (tlen === 10) {
						if (
							(rawRel.charCodeAt(start) | 32) === 115 &&
							(rawRel.charCodeAt(start + 1) | 32) === 116 &&
							(rawRel.charCodeAt(start + 2) | 32) === 121 &&
							(rawRel.charCodeAt(start + 3) | 32) === 108 &&
							(rawRel.charCodeAt(start + 4) | 32) === 101 &&
							(rawRel.charCodeAt(start + 5) | 32) === 115 &&
							(rawRel.charCodeAt(start + 6) | 32) === 104 &&
							(rawRel.charCodeAt(start + 7) | 32) === 101 &&
							(rawRel.charCodeAt(start + 8) | 32) === 101 &&
							(rawRel.charCodeAt(start + 9) | 32) === 116
						) {
							relKind = 1;
							break;
						}
					} else if (tlen === 13) {
						if (
							(rawRel.charCodeAt(start) | 32) === 109 &&
							(rawRel.charCodeAt(start + 1) | 32) === 111 &&
							(rawRel.charCodeAt(start + 2) | 32) === 100 &&
							(rawRel.charCodeAt(start + 3) | 32) === 117 &&
							(rawRel.charCodeAt(start + 4) | 32) === 108 &&
							(rawRel.charCodeAt(start + 5) | 32) === 101 &&
							(rawRel.charCodeAt(start + 6) | 32) === 112 &&
							(rawRel.charCodeAt(start + 7) | 32) === 114 &&
							(rawRel.charCodeAt(start + 8) | 32) === 101 &&
							(rawRel.charCodeAt(start + 9) | 32) === 108 &&
							(rawRel.charCodeAt(start + 10) | 32) === 111 &&
							(rawRel.charCodeAt(start + 11) | 32) === 97 &&
							(rawRel.charCodeAt(start + 12) | 32) === 100
						)
							flags |= 2;
					} else if (tlen === 7) {
						if (
							(rawRel.charCodeAt(start) | 32) === 112 &&
							(rawRel.charCodeAt(start + 1) | 32) === 114 &&
							(rawRel.charCodeAt(start + 2) | 32) === 101 &&
							(rawRel.charCodeAt(start + 3) | 32) === 108 &&
							(rawRel.charCodeAt(start + 4) | 32) === 111 &&
							(rawRel.charCodeAt(start + 5) | 32) === 97 &&
							(rawRel.charCodeAt(start + 6) | 32) === 100
						)
							flags |= 4;
					}
				}
				if (relKind === 0)
					relKind = (flags & 2) !== 0 ? 2 : (flags & 4) !== 0 ? 4 : 0;
				if (relKind === 1) return `style ${mode(element)}`;
				if (relKind === 2) return 'script cors';
				if (relKind === 4) {
					const rawAs = element.getAttribute('as');
					if (!rawAs) return null;
					if (rawAs === 'font') return 'font cors';
					if (PRELOAD_AS[rawAs]) return `${rawAs} ${mode(element)}`;
					const as = rawAs.toLowerCase();
					if (as === 'font') return 'font cors';
					if (PRELOAD_AS[as]) return `${as} ${mode(element)}`;
				}
				return null;
			}
			case 'video':
			case 'audio':
				return attribute === 'poster'
					? 'image no-cors'
					: `${name} ${mode(element)}`;
			case 'track':
				return 'track cors';
			default:
				return null;
		}
	};
	/**
	 * What a route inside a stylesheet is to the browser: an @import a
	 * style, a font face's source a font, anything else (a background, a
	 * cursor, a mask) an image
	 */
	const cssLoadKind = (text: string, at: number, target: string): string => {
		try {
			const schemeEnd = target.indexOf('://');
			const pathStart =
				schemeEnd >= 0 ? target.indexOf('/', schemeEnd + 3) : -1;
			const dir = moduleClient.directory;
			if (
				pathStart >= 0 &&
				target.indexOf('?', pathStart) === -1 &&
				target.indexOf('#', pathStart) === -1 &&
				target.indexOf('/.', pathStart) === -1
			) {
				if (target.startsWith(dir, pathStart)) {
					const kStart = pathStart + dir.length;
					if (
						target.startsWith('css', kStart) &&
						(kStart + 3 === target.length ||
							target.charCodeAt(kStart + 3) === 47)
					)
						return 'style no-cors';
				}
			} else {
				const rest = new URL(target, scopePrefix(moduleClient)).pathname.slice(
					dir.length,
				);
				const slash = rest.indexOf('/');
				const kind = slash === -1 ? rest : rest.slice(0, slash);
				if (kind === 'css') return 'style no-cors';
			}
		} catch (error) {
			// not a URL: as an image
		}
		const face = text.lastIndexOf('@font-face', at);
		return face !== -1 && text.lastIndexOf('}', at) < face
			? 'font cors'
			: 'image no-cors';
	};
	/**
	 * A copy's credentials, as the load it stands for has them: a no-cors
	 * load and a `crossorigin=use-credentials` one send them, any other
	 * CORS load (an anonymous one, a font, a module script) only to its
	 * own origin, so an answer that allows any origin (`*`, as Google
	 * Fonts and most CDNs send) passes its CORS check
	 */
	const loadCredentials = (
		load: string | null,
		element: Element | null = null,
	): RequestCredentials => {
		let owner = element;
		if (element?.localName === 'source' || element?.localName === 'track') {
			const parent = element.parentElement;
			owner =
				parent?.localName === 'picture' ? parent.querySelector('img') : parent;
		}
		if (!load?.endsWith(' cors')) return 'include';
		const co = owner?.getAttribute('crossorigin');
		return co !== null &&
			co !== undefined &&
			co.length === 15 &&
			(co === 'use-credentials' ||
				((co.charCodeAt(0) | 32) === 117 &&
					co.toLowerCase() === 'use-credentials'))
			? 'include'
			: 'same-origin';
	};
	/** a routed URL's copy, as a blob: URL (the proxy's form) */
	const copyOf = async (
		routed: string,
		page: string,
		state: Copy,
		depth = 4,
		load: string | null = null,
		fragments: string[] | null = null,
		credentials = loadCredentials(load),
	): Promise<string> => {
		// an SVG reference's fragment names the element in the copy
		const hash = routed.indexOf('#');
		const fragment = hash === -1 ? '' : routed.slice(hash);
		const response = await loadFetch(
			moduleClient,
			new URL(
				hash === -1 ? routed : routed.slice(0, hash),
				scopePrefix(moduleClient),
			).href,
			// the copy stands for the element's load, never a page's read
			// (a load the worker takes no metadata from is `copy`)
			load ?? 'copy',
			{ credentials },
		);
		if (!response.ok && response.status !== 0)
			throw new Error(String(response.status));
		const type = response.headers.get('content-type') ?? '';
		const body = CSS_MIME_RE.test(type)
			? new NativeBlob([await copyCSS(await response.text(), state, depth)], {
					type,
				})
			: await response.blob();
		// a copy the page may not read is kept out of its reach: an image's
		// URL is sealed, a script's or stylesheet's revoked once its load
		// has it (a video's or sound's must stay: its loads go on)
		const opaque = opaqueCopy(response);
		const kind =
			load === null
				? null
				: (() => {
						const sp = load.indexOf(' ');
						return sp === -1 ? load : load.slice(0, sp);
					})();
		let url: string;
		if (opaque && (kind === 'image' || kind === null))
			url = await sealed(
				body,
				state,
				fragments ?? (fragment ? [fragment] : EMPTY),
			);
		else {
			url = proxyBlobURL(
				Reflect.apply(createObjectURL, realm.URL, [body]) as string,
			);
			if (opaque && (kind === 'script' || kind === 'style'))
				(state.live ??= []).push(url);
		}
		state.made.push(url);
		blobLoads.set(url, page);
		if (opaqueMarked(response)) opaqueCopies.add(url);
		return url + fragment;
	};
	/**
	 * A script's copy at once, through the nearest controlled document's
	 * synchronous bridge: a script the page writes runs in place, blocking
	 * the parser as it does natively (its copy cannot wait). Only when the
	 * transport runs in the transport worker, where the bridge completes;
	 * bounded well under the bridge's own limit. Null when it cannot.
	 */
	const syncCopyOf = (
		routed: string,
		page: string,
		state: Copy,
		load: string | null = null,
		credentials: RequestCredentials = 'include',
	): string | null => {
		// where a waiting page stops the worker (WebKit), the bridge cannot
		// answer: the script loads from the host, which holds the load until
		// the copy the worker made asynchronously comes (the parser waits on
		// the network, not this thread; demo/syncRelay.js)
		if (moduleClient.syncFrozen) {
			const scope = scopePrefix(moduleClient);
			const token = () => Math.random().toString(36).slice(2);
			const held = `${scope}${SYNC_RELAY_ROUTE}/held/${token()}${token()}`;
			const hand = (init: RequestInit) =>
				fetch(held, { method: 'POST', ...init }).catch(noop);
			loadFetch(moduleClient, new URL(routed, scope).href, load ?? 'copy', {
				credentials,
			})
				.then(async (response) => {
					if (!response.ok && response.status !== 0)
						throw new Error(String(response.status));
					await hand({
						headers: {
							'content-type':
								response.headers.get('content-type') ?? 'text/javascript',
						},
						body: await response.arrayBuffer(),
					});
				})
				.catch(() => hand({}));
			blobLoads.set(held, page);
			return held;
		}
		if (!moduleClient.workerTransport) return null;
		// the bridge of the client the grant is announced through (it may
		// be of another bundle): its beacon is the request the worker sees
		const from = loadSource();
		const sync = (from?.client as DocumentClient | undefined)?.syncBridge;
		if (!from || !sync) return null;
		try {
			const target = new URL(routed, scopePrefix(moduleClient)).href;
			const token = from.announce(target, load ?? 'copy');
			if (token === null) return null;
			const response = sync.fetch(
				target,
				{
					credentials,
					// a Headers: the bridge passes on no other kind
					headers: new Headers({ [LOAD_HEADER]: token }),
				},
				false,
				5000,
			);
			if (!response.ok) return null;
			const url = proxyBlobURL(
				Reflect.apply(createObjectURL, realm.URL, [
					new NativeBlob([response.rawArrayBuffer], {
						type: response.headers.get('content-type') ?? 'text/javascript',
					}),
				]) as string,
			);
			state.made.push(url);
			blobLoads.set(url, page);
			if (response.headers.get(OPAQUE_COPY_HEADER) === 'opaque')
				(state.live ??= []).push(url);
			return url;
		} catch (error) {
			// a stuck or refused bridge: the copy is made the usual way
			return null;
		}
	};
	/** a value's copies are let go: no element shows them any more */
	const release = (state: Copy | undefined) => {
		if (!state) return;
		for (const url of state.made.splice(0)) {
			blobLoads.delete(url);
			opaqueCopies.delete(url);
			Reflect.apply(revokeObjectURL, realm.URL, [url]);
		}
		state.kept = undefined;
		state.live = undefined;
	};
	/**
	 * A script the page wrote got its copy during the write (syncCopyOf),
	 * in the markup: the element the parser makes from it loads the URL.
	 * A copy the page may not read is revoked once that element is in the
	 * document (its load has the URL by then), looked for after the write
	 * and a few times more (a parser held up by an earlier script).
	 */
	const endWritten = (state: Copy, url: string) => {
		const live = state.live;
		if (!live) return;
		const idx = live.indexOf(url);
		if (idx === -1) return;
		const next: string[] = [];
		for (let i = 0; i < live.length; i++) {
			if (live[i] !== url) next.push(live[i]);
		}
		state.live = next;
		const revoke = () => Reflect.apply(revokeObjectURL, realm.URL, [url]);
		const waits = [0, 50, 250, 1000, 5000, 24_000];
		const look = () => {
			let found: Element | null = null;
			try {
				found = Reflect.apply(nativeQuery, realm.document, [
					`script[src="${url}"],script[href="${url}"]`,
				]) as Element | null;
			} catch (error) {
				// a document that is gone
			}
			const wait = waits.shift();
			if (found || wait === undefined) revoke();
			else setTimeout(look, wait);
		};
		setTimeout(look, 0);
	};
	// async=false scripts run in the order they were added (the browser's
	// list of scripts that execute in order follows when each gets its
	// src): a copy is applied once every earlier one of its document's is
	const inOrder = new LazyWeakMap<
		object,
		{ value?: string; apply: (value: string) => void }[]
	>();
	const flush = (document: object) => {
		const queue = inOrder.get(document)!;
		let ready = 0;
		while (ready < queue.length && queue[ready].value !== undefined) ready++;
		if (ready === 0) return;
		if (ready === 1) {
			const entry = queue.shift()!;
			entry.apply(entry.value!);
			return;
		}
		const entries = queue.splice(0, ready);
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			entry.apply(entry.value!);
		}
	};
	/** a load attribute's copy (DOMAttributes placeLoad, past its fast path) */
	const placeCopy = (
		element: CustomElement,
		attribute: string,
		routed: string,
		urls: { routed: string; page: string }[] | null,
		compose: (copies: string[]) => string,
		retried: boolean,
		targets: { routed: string; page: string }[],
	) => {
		const existing = copies.get(element);
		const current = existing?.get(attribute);
		if (current?.routed === routed) {
			if (current.url) element.setAttribute(attribute, current.url);
			else element.removeAttribute(attribute);
			return;
		}
		const states = existing ?? new Map<string, Copy>();
		if (!existing) copies.set(element, states);
		const state: Copy = { routed, made: [] };
		if (retried) state.retried = true;
		states.set(attribute, state);
		// a module script's copy is its graph's (./moduleGraph.ts): one that
		// does not load gets a URL that fails, as its load does natively.
		// Check type="module" explicitly so classic <script crossorigin> is
		// never sent through the ES module graph loader.
		const rawScriptType =
			element.localName === 'script' ? element.getAttribute('type') : null;
		const module = rawScriptType !== null && isAsciiModuleType(rawScriptType);
		// markup the page writes: the element here is the clone the markup
		// is rewritten on; the parser makes the real one, which gets its copy
		// after the write (writtenLoads). A classic script is copied at once
		// below. (A module script does not hold up the parser, and one the
		// parser made with no src and no text has not started: it runs once
		// it gets its copy)
		if (moduleClient.writing && (element.localName !== 'script' || module)) {
			states.delete(attribute);
			element.removeAttribute(attribute);
			return;
		}
		// a script the page writes (its src, an SVG script's href): its copy
		// now, or it would never run
		if (
			(attribute === 'src' || element.namespaceURI === SVG_NAMESPACE) &&
			element.localName === 'script' &&
			moduleClient.writing &&
			targets.length === 1
		) {
			const load = loadKind(element, attribute);
			const url = syncCopyOf(
				routed,
				targets[0].page,
				state,
				load,
				loadCredentials(load, element),
			);
			if (url) {
				state.url = url;
				element.setAttribute(attribute, url);
				endWritten(state, url);
				release(current);
				return;
			}
		}
		// nothing loads until the copy is in
		element.removeAttribute(attribute);
		const apply = (value: string) => {
			if (states.get(attribute) !== state) {
				// replaced while it was on its way
				release(state);
				return;
			}
			state.url = value;
			const ownLive = !!state.live?.includes(value);
			usePrototype(element, CustomElement.prototype, (element) =>
				element.setAttribute(attribute, value),
			);
			endLive(element, state, value);
			release(current);
			// a sealed image whose cache entry went, a stylesheet put back
			// into the document after its URL was revoked: the load fails
			// where the native one would not, and is copied again, once
			if (
				!state.retried &&
				(state.sound === true ||
					(ownLive && loadKind(element, attribute)?.startsWith('style ')))
			)
				nativeElement.addEventListener.call(
					element,
					'error',
					(event) => {
						if (states.get(attribute) !== state) return;
						Reflect.apply(stopImmediate, event, []);
						states.delete(attribute);
						release(state);
						usePrototype(element, CustomElement.prototype, (element) =>
							placeLoad(element, attribute, routed, urls, compose, true),
						);
					},
					ONCE_CAPTURE,
				);
		};
		let settle = apply;
		if (
			attribute === 'src' &&
			element.localName === 'script' &&
			element.namespaceURI === HTML_NAMESPACE &&
			scriptAsync &&
			!Reflect.apply(scriptAsync, element, [])
		) {
			const document = element.ownerDocument;
			let queue = inOrder.get(document);
			if (!queue) {
				queue = [];
				inOrder.set(document, queue);
			}
			const entry: { value?: string; apply: (value: string) => void } = {
				apply,
			};
			queue.push(entry);
			settle = (value) => {
				entry.value = value;
				flush(document);
			};
		}
		// every copy is waited for: when one fails (the routed value is set,
		// which fails as it would have), the others are released with it
		const load = module ? null : loadKind(element, attribute);
		const credentials = module ? 'include' : loadCredentials(load, element);
		Promise.allSettled(
			targets.map(({ routed, page }) =>
				isRoute(routed)
					? module
						? deferred('moduleGraph')(moduleClient).load(
								new URL(routed, scopePrefix(moduleClient)).href,
							)
						: copyOf(routed, page, state, 4, load, null, credentials)
					: routed,
			),
		).then((results) => {
			if (results.every((result) => result.status === 'fulfilled'))
				settle(
					compose(
						results.map(
							(result) => (result as PromiseFulfilledResult<string>).value,
						),
					),
				);
			else {
				const prefixBase = scopePrefix(moduleClient);
				const prefixOrigin = prefixBase.slice(0, -moduleClient.scope.length);
				settle(
					module || routed.startsWith('file:')
						? `blob:${prefixOrigin || 'null'}/0`
						: routed,
				);
				release(state);
			}
		});
	};
	/** an element's inline style, its routes copied into its declaration */
	const copyInline = (element: Element, declaration: CSSStyleDeclaration) =>
		copyOwned(
			element,
			'style',
			() => nativeElement.getAttribute.call(element, 'style') ?? '',
			(copied) =>
				hookWrite(
					element,
					() => STYLE_ATTR,
					() => putCopies(declaration, copied),
				),
		);
	const textOf = (rule: CSSRule) => Reflect.apply(ruleText, rule, []) as string;
	const sheetText = (sheet: CSSStyleSheet | null | undefined) => {
		try {
			const rules = sheet?.cssRules;
			if (!rules?.length) return '';
			let text = textOf(rules[0]);
			for (let i = 1; i < rules.length; i++) text += `\n${textOf(rules[i])}`;
			return text;
		} catch (error) {
			return '';
		}
	};
	/** every rule of `container` that names routes, given their copies */
	const putBack = (
		container: CSSStyleSheet | CSSGroupingRule,
		copied: Map<string, string>,
		mark: (rule: CSSRule) => void,
	) => {
		const methods =
			container instanceof realm.CSSStyleSheet
				? nativeRules.sheet
				: nativeRules.group;
		const rules = container.cssRules;
		for (let i = 0; i < rules.length; i++) {
			const rule = rules[i];
			const ruleTextStr = textOf(rule);
			if (!hasRoute(ruleTextStr)) continue;
			// a style rule keeps its identity: its own declarations take the
			// copies (as an inline style does), its nested rules are entered
			if ('selectorText' in rule) {
				putCopies(
					Reflect.apply(ruleStyle, rule, []) as CSSStyleDeclaration,
					copied,
				);
				if ('cssRules' in rule)
					putBack(rule as unknown as CSSGroupingRule, copied, mark);
				continue;
			}
			// an @keyframes rule's keyframes take the copies as a style rule
			// does (they cannot be put back at a place)
			if ('appendRule' in rule) {
				if (keyframeStyle)
					for (const keyframe of (rule as CSSKeyframesRule).cssRules)
						if (hasRoute(textOf(keyframe)))
							putCopies(
								Reflect.apply(
									keyframeStyle,
									keyframe,
									EMPTY,
								) as CSSStyleDeclaration,
								copied,
							);
				continue;
			}
			// a grouping rule (@media, @supports, @layer) is entered
			if ('cssRules' in rule && !('styleSheet' in rule)) {
				putBack(rule as CSSGroupingRule, copied, mark);
				continue;
			}
			// @import and @font-face have no declarations to edit: put back
			// whole
			const text = withCopies(ruleTextStr, copied);
			try {
				Reflect.apply(methods.delete, container, [i]);
				Reflect.apply(methods.insert, container, [text, i]);
				mark(container.cssRules[i]);
			} catch (error) {
				// a rule the browser will not take back: it keeps its route
			}
		}
	};
	const copySheet = (style: StyleElement, mark: (rule: CSSRule) => void) =>
		copyOwned(
			style,
			'sheet',
			() => sheetText(style.sheet),
			(copied) => {
				if (style.sheet) putBack(style.sheet, copied, mark);
			},
		);
	// A sheet whose rules the page changed through the CSSOM in a document
	// no service worker controls (insertRule, addRule, replace,
	// replaceSync, deleteRule, a rule put inside another, a rule's own
	// declarations): the same. A <style>'s sheet is copied as its
	// element's, so the copies go when its text changes; any other (a
	// constructed sheet, a <link>'s, an @import's) holds its own. Once
	// for the writes of a task: a page that builds a sheet rule by rule
	// has it read once.
	const changedSheets = new LazyWeakSet<CSSStyleSheet>();
	const copyRules = (sheet: CSSStyleSheet) => {
		if (!uncontrolled() || changedSheets.has(sheet)) return;
		changedSheets.add(sheet);
		queueMicrotask(() => {
			changedSheets.delete(sheet);
			let style: StyleElement | null;
			try {
				style = moduleClient.styleElement(Reflect.apply(ownerNode, sheet, []));
			} catch (error) {
				return;
			}
			if (style) {
				// the sheet the element has now: one the page kept from before
				// its text changed shows nothing
				if (style.sheet === sheet)
					copySheet(style, sheetMarks.get(style) ?? noop);
				return;
			}
			copyOwned(
				sheet,
				'rules',
				() => sheetText(sheet),
				(copied) => putBack(sheet, copied, noop),
			);
		});
	};

	return { copies, release, placeCopy, copyInline, copySheet, copyRules };
}

export type UncontrolledCopies = ReturnType<typeof uncontrolledCopies>;
