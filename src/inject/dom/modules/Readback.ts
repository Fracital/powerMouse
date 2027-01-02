import { scriptPreamble } from '../../../prewrite';
import { parsedSpeculationRules } from '../../../scriptRoutes';
import Module from '../../Module';
import MixedContentModule from '../../modules/MixedContent';
import ProxyModule from '../../modules/Proxy';
import { unrouteURL } from '../../modules/Unroute';
import { LazyWeakMap } from '../../ownCollections';
import { blobLoads } from '../blobLoads';
import DocumentClient from '../Client';
import { HTML_NAMESPACE, SVG_NAMESPACE } from '../namespaces';
import { responseURLOf } from '../responseDocuments';
import {
	nativeDocumentFragment,
	nativeHTMLScriptElement,
} from './DOMContentHooks';
import { nativeElement, nativeGetter, nativeNode } from './DOMHooks';
import { hiddenMutation } from './MutationObserver';

/** what the page wrote into a script, and what the rewriter made of it */
interface ScriptSource {
	written: string;
	rewritten: string;
}

const SCRIPT_QUERY: unknown[] = ['script'];
const EMPTY_SCRIPTS: HTMLScriptElement[] = [];

/**
 * What a page reads back about itself is its own, never the route:
 * document.documentURI and window.origin agree with document.URL and
 * location, hashchange oldURL/newURL and the Navigation API's entry and
 * destination URLs are the page's, and a script element the page inserted
 * reads back (text, textContent, innerHTML, outerHTML, its text node) the
 * source the page wrote rather than the rewritten one that ran (an SVG
 * script its textContent).
 */
export default class ReadbackModule extends Module<DocumentClient> {
	apply() {
		this.applyURLs();
		this.applyScriptSource();
	}
	applyURLs() {
		const client = this.client;
		const proxyModule = client.getModule(ProxyModule)!;
		const global = client.global as typeof globalThis & Record<string, any>;

		const documentURI = Reflect.getOwnPropertyDescriptor(
			global.Document.prototype,
			'documentURI',
		)!;
		Reflect.defineProperty(global.Document.prototype, 'documentURI', {
			...documentURI,
			get: proxyModule.wrapFunction(documentURI.get!, (target, that, args) => {
				// (the native getter throws for what is no document)
				const native = Reflect.apply(target, that, args) as string;
				return client.documentURL(
					that,
					native,
					() => responseURLOf(that) ?? client.locationHref,
				);
			}),
		});

		// document.featurePolicy.getAllowlistForFeature() names origins, and
		// the document's own is the proxy's to the browser: a feature allowed
		// to `self` listed the proxy's origin. It reads as the page's. Only
		// this document's policy: a frame element's names what the browser
		// knows of the frame.
		const policyPrototype = (
			global.FeaturePolicy as { prototype: object } | undefined
		)?.prototype;
		const ownPolicy = Reflect.getOwnPropertyDescriptor(
			global.Document.prototype,
			'featurePolicy',
		)?.get;
		const allowlist =
			policyPrototype &&
			Reflect.getOwnPropertyDescriptor(
				policyPrototype,
				'getAllowlistForFeature',
			);
		if (policyPrototype && ownPolicy && typeof allowlist?.value === 'function')
			Reflect.defineProperty(policyPrototype, 'getAllowlistForFeature', {
				...allowlist,
				value: proxyModule.wrapFunction(
					allowlist.value as (...args: unknown[]) => unknown,
					(target, that, args) => {
						const list = Reflect.apply(target, that, args) as unknown;
						if (
							!Array.isArray(list) ||
							that !== Reflect.apply(ownPolicy, global.document, [])
						)
							return list;
						const real = global.location.origin;
						for (let i = 0; i < list.length; i++)
							if (list[i] === real) list[i] = client.origin;
						return list;
					},
				),
			});

		// an own accessor of the window, like location
		const origin = Reflect.getOwnPropertyDescriptor(global, 'origin');
		if (origin?.get)
			Reflect.defineProperty(global, 'origin', {
				...origin,
				get: proxyModule.wrapFunction(origin.get, (target, that, args) => {
					Reflect.apply(target, that, args);
					return client.origin;
				}),
			});

		// a routed URL the browser stored comes back as the page's; an image's
		// current source as the browser fetched it, upgraded to https when it
		// was mixed content (the worker upgraded it, src/mixedContent.ts), where
		// a srcset candidate (binary:set) was blocked instead
		const upgradedImage = (routed: string, page: string): string => {
			// (a kind with its marks, src/memoryMark.ts and src/sri.ts)
			let hasBinary = false;
			let at = routed.indexOf('/binary');
			while (at !== -1) {
				const c = routed.charCodeAt(at + 7);
				if (c === 47 || (c === 59 && routed.indexOf('/', at + 8) !== -1)) {
					hasBinary = true;
					break;
				}
				at = routed.indexOf('/binary', at + 7);
			}
			if (!hasBinary) return page;
			if (!page || page.indexOf(':') === -1) return page;
			try {
				const verdict = client
					.getModule(MixedContentModule)
					?.verdict(new URL(page), 'image');
				return verdict?.action === 'upgrade' ? verdict.url.href : page;
			} catch (error) {
				return page;
			}
		};
		const unrouteGetter = (
			target: object | undefined,
			key: string,
			image = false,
			/** a navigation's: one the page's policy refuses goes to a refusal URL */
			navigation = false,
		) => {
			if (!target) return;
			const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
			if (!descriptor?.get) return;
			Reflect.defineProperty(target, key, {
				...descriptor,
				get: proxyModule.wrapFunction(descriptor.get, (get, that, args) => {
					const value = Reflect.apply(get, that, args);
					if (typeof value !== 'string') return value;
					// a copy the inject loaded for a document no worker controls
					const copied = blobLoads.get(value);
					if (copied !== undefined) return copied;
					// (the URL the page's navigation named, as natively: the
					// browser refuses it after the navigate event; a frame's is
					// refused by its parent's policy, with a refusal URL of the
					// parent's)
					const refused = navigation
						? (client.refusedURI(value) ??
							client.parentClient()?.refusedURI(value))
						: null;
					if (refused) return refused.url;
					// (no route of a page's URL, such as an inline document's:
					// this document's own address is what its location reads, and
					// the proxy's address of anything else is not the page's to
					// read either way)
					const page =
						unrouteURL(client, value) ??
						(value === client.global.location.href
							? client.locationHref
							: value);
					return image ? upgradedImage(value, page) : page;
				}),
			});
		};
		unrouteGetter(global.HashChangeEvent?.prototype, 'oldURL');
		unrouteGetter(global.HashChangeEvent?.prototype, 'newURL');
		unrouteGetter(global.NavigationHistoryEntry?.prototype, 'url');
		unrouteGetter(global.NavigationDestination?.prototype, 'url', false, true);
		// the candidate the browser picked from src / srcset, as the page wrote it
		unrouteGetter(global.HTMLImageElement?.prototype, 'currentSrc', true);
		unrouteGetter(global.HTMLMediaElement?.prototype, 'currentSrc');
	}
	applyScriptSource() {
		const client = this.client;
		const proxyModule = client.getModule(ProxyModule)!;
		const global = client.global;
		const sources = new WeakMap<HTMLScriptElement, ScriptSource>();
		// a script the hooks filled where no wrapper here sees the text go in
		// (a child landing in a connected script, DOMContentHooks)
		// The rewritten text stands in the first text node and the others are
		// empty, so each reads back as the piece the page gave it for as long
		// as the script holds that text.
		const pieces = new LazyWeakMap<object, string>();
		client.scriptSource = (script, written, rewritten, texts) => {
			sources.set(script as HTMLScriptElement, { written, rewritten });
			for (const [text, piece] of texts) pieces.set(text, piece);
		};

		const HTML = HTML_NAMESPACE;
		const SVG = SVG_NAMESPACE;
		// Every insertion reads its nodes here, so they are read through the
		// browser's accessors called on the node rather than with a prototype
		// swapped in (usePrototype): the swaps were the largest part of the
		// hooks' time on a Google keystroke. A getter the page put on the
		// instance is passed by either way.
		const nativeNodeType = nativeGetter(nativeNode, 'nodeType');
		const nativeTextContent = nativeGetter(nativeNode, 'textContent');
		const nativeNamespace = nativeGetter(nativeElement, 'namespaceURI');
		const nativeLocalName = nativeGetter(nativeElement, 'localName');
		const nativeScriptText = nativeGetter(nativeHTMLScriptElement, 'text');
		const firstElementOf = {
			1: nativeGetter(nativeElement, 'firstElementChild'),
			11: nativeGetter(nativeDocumentFragment, 'firstElementChild'),
		};
		const queryOf = {
			1: nativeElement.querySelectorAll,
			11: nativeDocumentFragment.querySelectorAll,
		};
		// an SVG script has no `text`: its source is its textContent
		const nativeText = (script: HTMLScriptElement): string =>
			Reflect.apply(nativeNamespace, script, []) === HTML
				? (Reflect.apply(nativeScriptText, script, []) as string)
				: ((Reflect.apply(nativeTextContent, script, []) as string | null) ??
					'');
		const parentNodeGet = Reflect.getOwnPropertyDescriptor(
			global.Node.prototype,
			'parentNode',
		)!.get!;

		// the script elements (HTML or SVG) an insertion argument brings along
		const isScript = (element: Element) => {
			if (Reflect.apply(nativeLocalName, element, []) !== 'script')
				return false;
			const namespace = Reflect.apply(nativeNamespace, element, []);
			return namespace === HTML || namespace === SVG;
		};
		const scriptsIn = (node: unknown): HTMLScriptElement[] => {
			if (typeof node !== 'object' || node === null) return EMPTY_SCRIPTS;
			try {
				// the browser's nodeType, not a getter the page put on the node
				const nodeType = Reflect.apply(nativeNodeType, node, []) as number;
				if (nodeType === 1 && isScript(node as Element))
					return [node as HTMLScriptElement];
				if (nodeType !== 1 && nodeType !== 11) return EMPTY_SCRIPTS;
				// no element in it, no script (most insertions)
				if (Reflect.apply(firstElementOf[nodeType], node, []) === null)
					return EMPTY_SCRIPTS;
				const found = Reflect.apply(
					queryOf[nodeType],
					node,
					SCRIPT_QUERY,
				) as NodeListOf<Element>;
				const len = found.length;
				if (len === 0) return EMPTY_SCRIPTS;
				let scripts: HTMLScriptElement[] | null = null;
				for (let i = 0; i < len; i++) {
					const el = found[i];
					if (isScript(el)) {
						if (!scripts) scripts = [];
						scripts.push(el as HTMLScriptElement);
					}
				}
				return scripts ?? EMPTY_SCRIPTS;
			} catch (error) {
				return EMPTY_SCRIPTS;
			}
		};

		// Our wrapper runs outside DOMContentHooks' (registered later, so
		// wrapped last): the text before the call is what the page wrote, the
		// text after is what the rewriter made of it. A script whose text is
		// unchanged since the last insertion (a rewritten script moved) keeps
		// its record. One hook for each way of picking the inserted nodes,
		// shared by its wrappers (a hook made for each wrapper cost a frame a
		// function and a context apiece).
		const insertHook =
			(index: number | null) =>
			(target: Function, that: unknown, args: any[]) => {
				let pending: [HTMLScriptElement, string][] | null = null;
				const start = index === null ? 0 : index;
				const end =
					index === null
						? args.length
						: index < args.length
							? index + 1
							: index;
				for (let i = start; i < end; i++) {
					const scripts = scriptsIn(args[i]);
					for (let j = 0; j < scripts.length; j++) {
						const script = scripts[j];
						const text = nativeText(script);
						// a record of a script that was not rewritten (inserted into a
						// detached fragment first) is no reason to skip it
						const record = sources.get(script);
						if (
							!record ||
							record.written === record.rewritten ||
							record.rewritten !== text
						) {
							if (!pending) pending = [];
							pending.push([script, text]);
						}
					}
				}
				if (!pending) return Reflect.apply(target, that, args);
				try {
					return Reflect.apply(target, that, args);
				} finally {
					for (const [script, written] of pending)
						sources.set(script, { written, rewritten: nativeText(script) });
				}
			};
		const wrapInsert = (
			prototype: object,
			name: string,
			hook: ReturnType<typeof insertHook>,
		) => {
			const fn = (prototype as Record<string, any>)[name];
			if (typeof fn !== 'function') return;
			(prototype as Record<string, any>)[name] = proxyModule.wrapFunction(
				fn,
				hook,
			);
		};
		const first = insertHook(0);
		const all = insertHook(null);
		wrapInsert(global.Node.prototype, 'appendChild', first);
		wrapInsert(global.Node.prototype, 'insertBefore', first);
		wrapInsert(global.Node.prototype, 'replaceChild', first);
		for (const name of [
			'append',
			'prepend',
			'before',
			'after',
			'replaceWith',
			'replaceChildren',
		])
			wrapInsert(global.Element.prototype, name, all);
		// markup the page writes (document.write) is re-created into a
		// fragment, whose scripts are rewritten as they land in it
		for (const prototype of [
			global.DocumentFragment.prototype,
			global.Document.prototype,
		])
			for (const name of ['append', 'prepend', 'replaceChildren'])
				wrapInsert(prototype, name, all);
		wrapInsert(
			global.Element.prototype,
			'insertAdjacentElement',
			insertHook(1),
		);

		// the source the page wrote, while the element still holds the
		// rewritten text; a script the page edited afterwards reads natively
		const written = (script: HTMLScriptElement): string | undefined => {
			const record = sources.get(script);
			if (!record) return;
			const text = nativeText(script);
			if (record.written !== record.rewritten)
				return text === record.rewritten ? record.written : undefined;
			// recorded before the hooks rewrote it where no wrapper here saw
			// (markup a hook parses and inserts itself: insertAdjacentHTML)
			const rewritten = client.rewrittenScripts.get(script);
			if (
				rewritten !== undefined &&
				rewritten !== record.written &&
				text === rewritten
			) {
				sources.set(script, { written: record.written, rewritten });
				return record.written;
			}
		};
		// the recorded script `that` reads from: itself, or its text node
		const scriptOf = (that: unknown): HTMLScriptElement | undefined => {
			if (typeof that !== 'object' || that === null) return;
			if (sources.has(that as HTMLScriptElement))
				return that as HTMLScriptElement;
			try {
				const parent = Reflect.apply(
					parentNodeGet,
					that,
					[],
				) as HTMLScriptElement | null;
				if (parent && sources.has(parent)) return parent;
				const found = pendingScript(that) ?? pendingScript(parent);
				if (found) return found;
				if (client.speculationMarked)
					return markedRules(that) ?? markedRules(parent);
			} catch (error) {
				// not a node
			}
		};
		const PREAMBLE_HEAD = 'document.currentScript.textContent = "';
		// a script of the page's markup the parser has not run yet (loadHTML):
		// it holds the rewrite, and reads back as the page wrote it
		const pendingScript = (node: unknown): HTMLScriptElement | undefined => {
			if (!isScriptNode(node)) return;
			const text = nativeText(node);
			let written = client.pendingScripts?.get(text);
			if (written === undefined) {
				// fallback when pendingScripts missed or cleared: extract the
				// original source from scriptPreamble so scriptlets (e.g. uBO
				// rpnt on YouTube) never regex-replace inside its string literal
				const at = text.indexOf(PREAMBLE_HEAD);
				if (at !== -1 && at < 512) {
					let end = at + PREAMBLE_HEAD.length;
					for (; end < text.length; end++) {
						const ch = text.charCodeAt(end);
						if (ch === 92) end++;
						else if (ch === 34) break;
					}
					if (end < text.length)
						try {
							written = JSON.parse(
								text.slice(at + PREAMBLE_HEAD.length - 1, end + 1),
							) as string;
						} catch (error) {
							// malformed literal
						}
				}
			}
			if (written === undefined) return;
			sources.set(node, { written, rewritten: text });
			return node;
		};
		// speculation rules of the page's markup, which the parser made with
		// the page's text marked (scriptRoutes.ts markedSpeculationRules)
		const markedRules = (node: unknown): HTMLScriptElement | undefined => {
			if (
				!isScriptNode(node) ||
				Reflect.apply(nativeNamespace, node, []) !== HTML
			)
				return;
			const text = nativeText(node);
			const written = parsedSpeculationRules(text);
			if (written === null) return;
			sources.set(node, { written, rewritten: text });
			return node;
		};
		const wrapTextGetter = (prototype: object, key: string) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key);
			if (!descriptor?.get) return;
			Reflect.defineProperty(prototype, key, {
				...descriptor,
				get: proxyModule.wrapFunction(descriptor.get, (target, that, args) => {
					const value = Reflect.apply(target, that, args);
					const script = scriptOf(that);
					if (!script || typeof value !== 'string') return value;
					const source = written(script);
					// one of several text nodes the script's text was given in
					const piece = script === that ? undefined : pieces.get(that);
					if (piece !== undefined && source !== undefined) return piece;
					// the text node holds the whole rewritten script
					return source !== undefined &&
						value === sources.get(script)!.rewritten
						? source
						: value;
				}),
			});
		};
		wrapTextGetter(global.Node.prototype, 'textContent');
		wrapTextGetter(global.Node.prototype, 'nodeValue');
		wrapTextGetter(global.CharacterData.prototype, 'data');
		wrapTextGetter(global.HTMLScriptElement.prototype, 'text');
		// Chrome (Trusted Types) gives scripts their own textContent and
		// innerText accessors, which shadow the ones on Node and HTMLElement
		wrapTextGetter(global.HTMLScriptElement.prototype, 'textContent');
		wrapTextGetter(global.HTMLScriptElement.prototype, 'innerText');

		// a connected script's text set by the page runs at once, rewritten by
		// the setter (prepareScriptText): what it was given is what it wrote
		const isScriptNode = (that: unknown): that is HTMLScriptElement => {
			try {
				return (
					typeof that === 'object' &&
					that !== null &&
					Reflect.apply(nativeNodeType, that, []) === 1 &&
					isScript(that as Element)
				);
			} catch (error) {
				return false;
			}
		};
		// A classic script's first statement puts the source the page wrote back
		// in its element (prewrite.ts scriptPreamble), a mutation of the page's
		// tree no native script makes: an observer heard of it, and its
		// microtask was queued before the script's own promise reactions, so
		// the observer ran first. The text is put back from a microtask queued
		// as the script starts, with no observer hearing of it (until then the
		// script reads back as written from its record), and the observers'
		// microtask is queued by what the parser inserts after the script, as
		// natively.
		const currentScriptGet = nativeGetter(
			global.Document.prototype,
			'currentScript',
		);
		const queueMicrotask = global.queueMicrotask;
		let restores: [HTMLScriptElement, string, string][] | null = null;
		const restore = () => {
			const list = restores!;
			restores = null;
			hiddenMutation(() => {
				for (let i = 0; i < list.length; i++) {
					const entry = list[i];
					const script = entry[0];
					const source = entry[1];
					if (nativeText(script) === entry[2]) {
						client.scriptText(script, source);
						sources.set(script, { written: source, rewritten: source });
					}
				}
			});
		};
		const isPreamble = (that: unknown, value: unknown): boolean => {
			// (an SVG script's source goes back as before: the text setter put
			// back is an HTML script's)
			if (
				typeof value !== 'string' ||
				!isScriptNode(that) ||
				Reflect.apply(nativeNamespace, that, []) !== HTML ||
				that !== Reflect.apply(currentScriptGet, global.document, [])
			)
				return false;
			const text = nativeText(that);
			const at = text.indexOf('document.currentScript.textContent = ');
			return (
				at !== -1 &&
				at < 512 &&
				text.length > value.length &&
				text.startsWith(scriptPreamble(value), at)
			);
		};
		const wrapTextSetter = (prototype: object, key: string) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key);
			if (!descriptor?.set) return;
			Reflect.defineProperty(prototype, key, {
				...descriptor,
				set: proxyModule.wrapFunction(descriptor.set, (target, that, args) => {
					if (key === 'textContent' && isPreamble(that, args[0])) {
						const script = that as HTMLScriptElement;
						const rewritten = nativeText(script);
						sources.set(script, { written: args[0], rewritten });
						if (!restores) {
							restores = [];
							Reflect.apply(queueMicrotask, global, [restore]);
						}
						restores.push([script, args[0], rewritten]);
						return;
					}
					const result = Reflect.apply(target, that, args);
					if (isScriptNode(that)) {
						// unchanged (detached, or the running script restoring its
						// source): recorded as written, for a rewrite on insertion
						sources.set(that, {
							// (textContent's null is the empty string)
							written:
								key === 'textContent' &&
								(args[0] === null || args[0] === undefined)
									? ''
									: String(args[0]),
							rewritten: nativeText(that),
						});
					}
					return result;
				}),
			});
		};
		wrapTextSetter(global.HTMLScriptElement.prototype, 'text');
		wrapTextSetter(global.Node.prototype, 'textContent');
		wrapTextSetter(global.HTMLScriptElement.prototype, 'textContent');

		// serialised markup: the rewritten text of every recorded script in
		// it (the element itself included) replaced by what the page wrote
		const restoreScripts = (that: Element, markup: string): string => {
			for (const script of scriptsIn(that)) {
				const source = written(script);
				if (source === undefined) continue;
				const { rewritten } = sources.get(script)!;
				const index = markup.indexOf(rewritten);
				if (index === -1) continue;
				markup =
					markup.slice(0, index) +
					source +
					markup.slice(index + rewritten.length);
			}
			return markup;
		};
		const wrapMarkupGetter = (key: string) => {
			const descriptor = Reflect.getOwnPropertyDescriptor(
				global.Element.prototype,
				key,
			);
			if (!descriptor?.get) return;
			Reflect.defineProperty(global.Element.prototype, key, {
				...descriptor,
				get: proxyModule.wrapFunction(
					descriptor.get,
					(target, that: Element, args) =>
						restoreScripts(that, Reflect.apply(target, that, args)),
				),
			});
		};
		wrapMarkupGetter('innerHTML');
		wrapMarkupGetter('outerHTML');
		// getHTML is a method: the same for what it returns
		const getHTML = (global.Element.prototype as { getHTML?: unknown }).getHTML;
		if (typeof getHTML === 'function')
			(global.Element.prototype as { getHTML: unknown }).getHTML =
				proxyModule.wrapFunction(
					getHTML as (options?: unknown) => string,
					(target, that: Element, args) =>
						restoreScripts(that, Reflect.apply(target, that, args) as string),
				);
	}
}
