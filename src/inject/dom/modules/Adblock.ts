import type { CompiledFilter } from '../../../blocker/procedural';
import {
	ADBLOCK_PORT,
	type AdblockMode,
	type AdblockPage,
} from '../../../blocker/types';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { LazyWeakMap } from '../../ownCollections';
import type { AdReplaceCommand, AdReplaceController } from '../adReplace';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { deferred } from '../deferred';

/**
 * The cosmetic side of the built-in blocker in a document (docs/adblock.md).
 * The service worker asks the engine what the lists say of the document's
 * URL and hands the answer over in the shell, before the page's markup:
 *
 * - the hide selectors become rules of a constructed stylesheet the
 *   document adopts. A content blocker's stylesheet is the user agent's and
 *   the page cannot read it; this one is an author's, so the page's
 *   `document.adoptedStyleSheets` is kept as a list of the page's own sheets
 *   (a view over the real list, which ends with the blocker's), and nothing
 *   is added to the DOM or to `document.styleSheets`;
 * - the generic rules for classes and ids are not all sent (the lists hold
 *   tens of thousands): the classes and ids the document really uses are
 *   collected from mutation records and asked of the worker in batches, and
 *   what it answers is added to the sheet;
 * - the procedural filters, which the crate only parses, run here
 *   (src/blocker/procedural.ts) after every batch of mutations;
 * - the scriptlets, already rewritten by the worker like any script of the
 *   page, run once the document is opened for the page's markup and before
 *   its first script, so what they wrap is the proxy's hooks and what they
 *   see is the page's own URLs.
 *
 * The mutation callback only queues the records' elements (weakly) and
 * arms a timer: typing in a page mutates on every key, and the work
 * (reading classes, asking the worker, running the procedural filters) is
 * done in slices off that path.
 *
 * All of it uses natives taken in `apply`, which runs before every other
 * module's (the module is added first) and takes nothing unless the blocker
 * is on: with it off a frame pays for none of this.
 */
export default class AdblockModule extends Module<DocumentClient> {
	#adopted = new WeakMap<object, Adopted>();
	apply() {
		const client = this.client;
		if (!client.blocking) return;
		const global = client.global;
		if (typeof global.CSSStyleSheet !== 'function') return;
		let natives: Natives;
		try {
			natives = takeNatives(global);
		} catch (error) {
			return;
		}
		this.#hideSheet(natives);
		// the shell hands over what the lists say of this document
		client.adblock = (page) => {
			try {
				start(client, natives, page, this.#adopted);
			} catch (error) {
				console.warn('Stomp: the cosmetic rules could not be applied', error);
			}
		};
	}
	/** the page's `adoptedStyleSheets` is the list of its own sheets */
	#hideSheet(natives: Natives) {
		const proxyModule = this.client.getModule(ProxyModule)!;
		const adopted = this.#adopted;
		const prototype = this.client.global.Document.prototype;
		Reflect.defineProperty(prototype, 'adoptedStyleSheets', {
			...natives.adopted,
			get: proxyModule.wrapFunction(
				natives.adopted.get!,
				(target, that, args) => {
					const state = adopted.get(that as object);
					return state ? state.view : Reflect.apply(target, that, args);
				},
			),
			set: proxyModule.wrapFunction(
				natives.adopted.set!,
				(target, that, args) => {
					const state = adopted.get(that as object);
					// the native setter converts and checks the page's value, and
					// throws what the page would have seen; the blocker's sheet
					// goes back on the end of whatever it took
					Reflect.apply(target, that, args);
					if (!state) return;
					const taken = Reflect.apply(
						natives.adopted.get!,
						that,
						[],
					) as ArrayLike<CSSStyleSheet>;
					state.own.length = 0;
					for (let i = 0; i < taken.length; i++)
						if (taken[i] !== state.sheet)
							state.own[state.own.length] = taken[i];
					state.commit(state.own);
				},
			),
		});
	}
}

/** a document's adopted sheets: the page's own, and the blocker's after them */
interface Adopted {
	sheet: CSSStyleSheet;
	/** the page's own sheets, an array of the page's realm */
	own: CSSStyleSheet[];
	/** what the page reads: `own` behind a proxy that keeps the real list in step */
	view: CSSStyleSheet[];
	/** the real list becomes `list` and the blocker's sheet; throws what the native setter throws */
	commit(list: ArrayLike<unknown>): void;
}

type Getter = () => unknown;

export interface Natives {
	Function: FunctionConstructor;
	Array: ArrayConstructor;
	Sheet: typeof CSSStyleSheet;
	replaceSync: (text: string) => void;
	insertRule: (rule: string, index?: number) => number;
	rulesLength: (sheet: CSSStyleSheet) => number;
	adopted: PropertyDescriptor;
	documentQuery: Function;
	elementQuery: Function;
	closest: Function;
	getAttribute: Function;
	getAttributeNames: Function;
	removeAttribute: Function;
	setAttribute: Function;
	remove: Function;
	parentElement: Getter;
	textContent: Getter;
	nodeType: Getter;
	listLength: Getter;
	getComputedStyle: Function;
	getPropertyValue: Function;
	setProperty: Function;
	styleOf: (element: Element) => CSSStyleDeclaration | null;
	evaluate: Function;
	snapshotLength: Getter;
	snapshotItem: Function;
	Observer: typeof MutationObserver;
	observe: Function;
	disconnect: Function;
	recordType: Getter;
	recordTarget: Getter;
	recordAdded: Getter;
	setTimeout: Function;
	clearTimeout: Function;
	createElement: Function;
	attachShadow: Function;
	insertAdjacentElement: Function;
	appendChild: Function;
	addEventListener: Function;
	iframeSrcSet: (value: string) => void;
	getBoundingClientRect: Function;
	tagName: Getter;
	isConnected: Getter;
	contains: Function;
	elementQueryOne: Function;
	MessageChannel: typeof MessageChannel;
	windowParent: Getter | undefined;
}

function takeNatives(global: typeof globalThis): Natives {
	const getter = (prototype: object, key: string): Getter =>
		Reflect.getOwnPropertyDescriptor(prototype, key)!.get! as Getter;
	const document = global.Document.prototype;
	const element = global.Element.prototype;
	const node = global.Node.prototype;
	const sheet = global.CSSStyleSheet.prototype;
	const declaration = global.CSSStyleDeclaration.prototype;
	const record = global.MutationRecord.prototype;
	const list = global.NodeList.prototype;
	const rules = getter(sheet, 'cssRules');
	const rulesLength = getter(global.CSSRuleList.prototype, 'length');
	// an element's inline style, by the interface that carries it
	const styles = [
		global.HTMLElement,
		global.SVGElement,
		(global as { MathMLElement?: typeof Element }).MathMLElement,
	]
		.map((constructor) =>
			constructor
				? Reflect.getOwnPropertyDescriptor(constructor.prototype, 'style')?.get
				: undefined,
		)
		.filter((get): get is () => CSSStyleDeclaration => !!get);
	return {
		Function: global.Function,
		Array: global.Array,
		Sheet: global.CSSStyleSheet,
		replaceSync: sheet.replaceSync,
		insertRule: sheet.insertRule,
		rulesLength: (target) =>
			Reflect.apply(
				rulesLength,
				Reflect.apply(rules, target, []),
				[],
			) as number,
		adopted: Reflect.getOwnPropertyDescriptor(document, 'adoptedStyleSheets')!,
		documentQuery: document.querySelectorAll,
		elementQuery: element.querySelectorAll,
		closest: element.closest,
		getAttribute: element.getAttribute,
		getAttributeNames: element.getAttributeNames,
		removeAttribute: element.removeAttribute,
		setAttribute: element.setAttribute,
		remove: element.remove,
		parentElement: getter(node, 'parentElement'),
		textContent: getter(node, 'textContent'),
		nodeType: getter(node, 'nodeType'),
		listLength: getter(list, 'length'),
		getComputedStyle: global.getComputedStyle,
		getPropertyValue: declaration.getPropertyValue,
		setProperty: declaration.setProperty,
		styleOf: (target) => {
			for (const get of styles)
				try {
					return Reflect.apply(get, target, []);
				} catch (error) {
					// not this interface's element
				}
			return null;
		},
		evaluate: document.evaluate,
		snapshotLength: getter(global.XPathResult.prototype, 'snapshotLength'),
		snapshotItem: global.XPathResult.prototype.snapshotItem,
		Observer: global.MutationObserver,
		observe: global.MutationObserver.prototype.observe,
		disconnect: global.MutationObserver.prototype.disconnect,
		recordType: getter(record, 'type'),
		recordTarget: getter(record, 'target'),
		recordAdded: getter(record, 'addedNodes'),
		setTimeout: global.setTimeout,
		clearTimeout: global.clearTimeout,
		createElement: document.createElement,
		attachShadow: element.attachShadow,
		insertAdjacentElement: element.insertAdjacentElement,
		appendChild: node.appendChild,
		addEventListener: global.EventTarget.prototype.addEventListener,
		iframeSrcSet: Reflect.getOwnPropertyDescriptor(
			global.HTMLIFrameElement.prototype,
			'src',
		)!.set! as (value: string) => void,
		getBoundingClientRect: element.getBoundingClientRect,
		tagName: getter(element, 'tagName'),
		isConnected: getter(node, 'isConnected'),
		contains: node.contains,
		elementQueryOne: element.querySelector,
		MessageChannel: global.MessageChannel,
		windowParent: (Reflect.getOwnPropertyDescriptor(global, 'parent')?.get ??
			Reflect.getOwnPropertyDescriptor(global.Window?.prototype ?? {}, 'parent')
				?.get) as Getter | undefined,
	};
}

/** taken before the page runs */
const NativeWeakRef = WeakRef;
/** elements a slice of the queue reads before it yields */
const SLICE_ELEMENTS = 2000;
/** ms the first batch of mutations waits, and every later one */
const FIRST_BATCH_MS = 0;
const BATCH_MS = 60;
/** ms between two runs of the procedural filters */
const PROCEDURAL_MS = 250;

function start(
	client: DocumentClient,
	natives: Natives,
	page: AdblockPage,
	adopted: WeakMap<object, Adopted>,
) {
	const global = client.global;
	const document = global.document;
	// a window another realm's bundle runs (an initial about:blank its
	// parent read, whose Window the frame's document keeps): a node this
	// bundle reads first, from a mutation record or a query, is wrapped in
	// the bundle's realm, once, and the page then gets it with that realm's
	// prototypes and natives (its <head> appended scripts unrewritten:
	// helper-seal). There the lists' selectors still hide what they name, and
	// the scriptlets run, but nothing reads the document's nodes: no generic
	// rules by class and id, no procedural filters
	const foreign = global !== globalThis;
	const elements = (found: unknown): Element[] => {
		const out: Element[] = [];
		const length = Reflect.apply(natives.listLength, found, []) as number;
		for (let i = 0; i < length; i++) out.push((found as ArrayLike<Element>)[i]);
		return out;
	};
	const queryAll = (root: Document | Element, selector: string) =>
		elements(
			Reflect.apply(
				root === document ? natives.documentQuery : natives.elementQuery,
				root,
				[
					client.obfuscateSelector
						? client.obfuscateSelector(selector)
						: selector,
				],
			),
		);

	// the sheet: the lists' selectors, one rule each (a selector this browser
	// does not take drops its own rule only), and the filters that are a
	// plain selector with a style
	const filters: CompiledFilter[] = [];
	const rules: string[] = [];
	for (const selector of page.hide)
		rules.push(`${selector}{display:none!important}`);
	for (const json of page.procedural) {
		// (a deferred part: most sites have no procedural filter)
		const filter = deferred('compileFilter')(json);
		if (!filter) continue;
		if (filter.css) rules.push(filter.css);
		else if (!foreign) filters.push(filter);
	}
	// what runs them, of the same part (most sites have none)
	const runFilters = filters.length
		? deferred('proceduralRunner')(
				natives,
				global,
				document,
				`${client.url.url.pathname}${client.url.url.search}`,
				filters,
				queryAll,
			)
		: null;
	const sheet = new natives.Sheet();
	const allSelectors: string[] = [...page.hide];
	const allRules: string[] = [...rules];
	let enabled = true;
	const applySheet = () => {
		let css = '';
		if (enabled && allRules.length) {
			css = allRules[0];
			for (let i = 1; i < allRules.length; i++) css += `\n${allRules[i]}`;
		}
		Reflect.apply(natives.replaceSync, sheet, [
			css && client.obfuscateCSS ? client.obfuscateCSS(css) : css,
		]);
	};
	applySheet();
	const addRule = (rule: string) => {
		allRules.push(rule);
		if (!enabled) return;
		try {
			Reflect.apply(natives.insertRule, sheet, [
				client.obfuscateCSS ? client.obfuscateCSS(rule) : rule,
				natives.rulesLength(sheet),
			]);
		} catch (error) {
			// not a selector this browser takes
		}
	};

	// Direct private channel to StompController on top-level proxied documents
	// for ad-slot replacement ('replace' mode) and live setAdblock() switching.
	let replacer: AdReplaceController | null = null;
	let replacerMax = 0;
	let replacerLazy = false;
	let port: MessagePort | null = null;
	let syncObserve: (() => void) | null = null;
	const startReplacer = (maxSlots: number, lazyMount = !!page.lazyMount) => {
		if (!port) return;
		if (replacer) {
			if (replacerMax === maxSlots && replacerLazy === lazyMount) return;
			replacer.destroy();
			replacer = null;
		}
		replacerMax = maxSlots;
		replacerLazy = lazyMount;
		replacer = deferred('createAdReplace')(
			natives,
			global,
			document,
			maxSlots,
			allSelectors,
			queryAll,
			client.deobfuscateAttr
				? (name, value) => client.deobfuscateAttr!(name, value)
				: undefined,
			(fn) => client.ownCallback(fn),
			(slot) => {
				try {
					port?.postMessage(slot);
				} catch (error) {
					// port closed or detached
				}
			},
			lazyMount,
		);
		replacer.scan();
	};
	if (
		!client.nested &&
		!foreign &&
		typeof natives.MessageChannel === 'function'
	) {
		const ch = new natives.MessageChannel();
		port = ch.port1;
		port.onmessage = (event: MessageEvent) => {
			const msg = event.data as
				| AdReplaceCommand
				| {
						type: 'mode';
						enabled: boolean;
						mode?: AdblockMode;
						maxSlots?: number;
						lazyMount?: boolean;
				  }
				| null;
			if (!msg || typeof msg !== 'object') return;
			if (msg.type === 'mode') {
				enabled = msg.enabled;
				if (!enabled || msg.mode !== 'replace') {
					replacer?.destroy();
					replacer = null;
				}
				applySheet();
				if (enabled && msg.mode === 'replace')
					startReplacer(msg.maxSlots ?? 4, !!msg.lazyMount);
				syncObserve?.();
				return;
			}
			replacer?.command(msg);
		};
		client.postToHost({ [ADBLOCK_PORT]: { url: client.url.toString() } }, [
			ch.port2,
		]);
		if (page.mode === 'replace') startReplacer(page.maxSlots ?? 4);
	}

	// adopted after the page's own sheets, which the page keeps reading and
	// writing as the whole list (AdblockModule's accessor)
	const own = new natives.Array() as CSSStyleSheet[];
	const commit = (list: ArrayLike<unknown>) => {
		const next: unknown[] = [];
		for (let i = 0; i < list.length; i++) next.push(list[i]);
		next.push(sheet);
		Reflect.apply(natives.adopted.set!, document, [next]);
	};
	const changed = (
		target: CSSStyleSheet[],
		change: (copy: CSSStyleSheet[]) => boolean,
	): boolean => {
		const copy: CSSStyleSheet[] = [];
		copy.length = target.length;
		for (let i = 0; i < target.length; i++)
			if (i in target) copy[i] = target[i];
		if (!change(copy)) return false;
		commit(copy);
		return true;
	};
	const view = new Proxy(own, {
		// every write to the page's list goes to the real one first, which
		// refuses what the browser refuses (a sheet of another document, a
		// value that is no sheet) with the browser's own error
		defineProperty: (target, key, descriptor) =>
			changed(target, (copy) =>
				Reflect.defineProperty(copy, key, descriptor),
			) && Reflect.defineProperty(target, key, descriptor),
		deleteProperty: (target, key) =>
			changed(target, (copy) => Reflect.deleteProperty(copy, key)) &&
			Reflect.deleteProperty(target, key),
	});
	const state: Adopted = { sheet, own, view, commit };
	const adopt = () => {
		// what the document holds now (a page's document.open() keeps them)
		const held = Reflect.apply(
			natives.adopted.get!,
			document,
			[],
		) as ArrayLike<CSSStyleSheet>;
		own.length = 0;
		for (let i = 0; i < held.length; i++)
			if (held[i] !== sheet) own[own.length] = held[i];
		commit(own);
		adopted.set(document, state);
	};
	adopt();

	// the generic rules: the classes and ids the document uses, asked of
	// the worker once each
	const generic = !page.generichide && !foreign;
	const seen = new Set<string>();
	const seenClassStrings = new Set<string>();
	let classes: string[] = [];
	let ids: string[] = [];
	const note = (element: Element) => {
		const rawId = Reflect.apply(natives.getAttribute, element, ['id']) as
			string | null;
		const id =
			rawId && client.deobfuscateAttr
				? client.deobfuscateAttr('id', rawId)
				: rawId;
		if (id) {
			const idKey = `#${id}`;
			if (!seen.has(idKey)) {
				seen.add(idKey);
				ids.push(id);
			}
		}
		const rawNames = Reflect.apply(natives.getAttribute, element, ['class']) as
			string | null;
		if (!rawNames || seenClassStrings.has(rawNames)) return;
		if (seenClassStrings.size < 4096) seenClassStrings.add(rawNames);
		const names = client.deobfuscateAttr
			? client.deobfuscateAttr('class', rawNames)
			: rawNames;
		if (!names) return;
		const len = names.length;
		let pos = 0;
		while (pos < len) {
			let c = names.charCodeAt(pos);
			if (c === 32 || (c >= 9 && c <= 13)) {
				pos++;
				continue;
			}
			let end = pos + 1;
			while (end < len) {
				c = names.charCodeAt(end);
				if (c === 32 || (c >= 9 && c <= 13)) break;
				end++;
			}
			const name = pos === 0 && end === len ? names : names.slice(pos, end);
			const key = `.${name}`;
			if (!seen.has(key)) {
				seen.add(key);
				classes.push(name);
			}
			pos = end + 1;
		}
	};
	const origin = global.location.origin;
	let asking = false;
	const serializePlainStringArray = (list: string[]): string | null => {
		const n = list.length;
		if (n === 0) return '[]';
		let out = '["';
		for (let i = 0; i < n; i++) {
			const s = list[i];
			for (let j = 0; j < s.length; j++) {
				const c = s.charCodeAt(j);
				if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
					return null;
			}
			if (i > 0) out += '","';
			out += s;
		}
		return `${out}"]`;
	};
	const ask = () => {
		if (asking || (!classes.length && !ids.length)) return;
		// about:srcdoc and blob: documents have no proxy-origin URL to ask
		const protocol = global.location.protocol;
		if (protocol !== 'http:' && protocol !== 'https:') return;
		asking = true;
		const cJson = serializePlainStringArray(classes);
		const iJson = cJson !== null ? serializePlainStringArray(ids) : null;
		const eJson =
			iJson !== null ? serializePlainStringArray(page.exceptions) : null;
		const body =
			cJson !== null && iJson !== null && eJson !== null
				? `{"classes":${cJson},"ids":${iJson},"exceptions":${eJson}}`
				: JSON.stringify({ classes, ids, exceptions: page.exceptions });
		classes = [];
		ids = [];
		fetch(`${origin}${client.directory}adblock`, { method: 'POST', body })
			.then((response) => response.json())
			.then((selectors: unknown) => {
				if (!Array.isArray(selectors)) return;
				const added: string[] = [];
				for (const selector of selectors)
					if (typeof selector === 'string') {
						allSelectors.push(selector);
						added.push(selector);
					}
				if (added.length) {
					// Batch selectors into grouped rules to minimize insertRule/obfuscateCSS calls
					for (let i = 0; i < added.length; i += 32) {
						const chunk = added.slice(i, i + 32);
						let joined = chunk[0];
						for (let j = 1; j < chunk.length; j++) joined += `,${chunk[j]}`;
						const grouped = `${joined}{display:none!important}`;
						const before = allRules.length;
						allRules.push(grouped);
						if (!enabled) continue;
						try {
							Reflect.apply(natives.insertRule, sheet, [
								client.obfuscateCSS ? client.obfuscateCSS(grouped) : grouped,
								natives.rulesLength(sheet),
							]);
						} catch {
							// One invalid selector in chunk: fall back per-selector
							allRules.length = before;
							for (const s of chunk) addRule(`${s}{display:none!important}`);
						}
					}
					replacer?.addSelectors(added);
				}
			})
			.catch(() => {})
			.finally(() => {
				asking = false;
				if (classes.length || ids.length) ask();
			});
	};

	// the procedural filters (./procedural.ts proceduralRunner)
	let proceduralAt = 0;
	let proceduralArmed = false;
	const procedural = () => {
		proceduralArmed = false;
		proceduralAt = Date.now();
		runFilters!();
	};
	const later = (callback: () => void, ms: number) =>
		Reflect.apply(natives.setTimeout, global, [
			client.ownCallback(callback),
			ms,
		]);
	const armProcedural = () => {
		if (!filters.length || proceduralArmed) return;
		proceduralArmed = true;
		later(procedural, Math.max(0, proceduralAt + PROCEDURAL_MS - Date.now()));
	};

	// the elements of the mutation records wait in a queue a timer reads in
	// slices, held weakly: a subtree the page writes and drops again (an
	// innerHTML it reads back, a list it rebuilds) is the page's to free
	// before the queue reaches it, and its classes are nobody's then. `deep`:
	// an added element, whose subtree is read too. An element is queued once
	// until a slice reads it (`queued`: whether it waits as an added one),
	// and the slice reads what it is then: a page that set an element's
	// class 20,000 times queued it 20,000 times, and taking each entry off
	// the front of the list moved all the others (a second of main thread)
	let queue: { element: WeakRef<Element>; deep: boolean }[] = [];
	let head = 0;
	const queued = new LazyWeakMap<Element, boolean>();
	const enqueue = (element: Element, deep: boolean) => {
		const waiting = queued.get(element);
		if (waiting === true || (waiting === false && !deep)) return;
		queued.set(element, deep);
		queue.push({ element: new NativeWeakRef(element), deep });
	};
	let armed = false;
	let first = true;
	let sawAdded = false;
	const drain = () => {
		armed = false;
		const hadAdded = sawAdded;
		sawAdded = false;
		let drainedAny = false;
		let budget = SLICE_ELEMENTS;
		while (head < queue.length && budget > 0) {
			const { element, deep } = queue[head++];
			const target = element.deref();
			if (!target) continue;
			queued.delete(target);
			drainedAny = true;
			note(target);
			budget--;
			if (!deep) continue;
			const inside = queryAll(target, '[class],[id]');
			const limit = inside.length < budget ? inside.length : budget;
			for (let i = 0; i < limit; i++) note(inside[i]!);
			budget -= limit;
			// Re-queue remaining descendants of a huge subtree (e.g. React hydration)
			// so one mutation cannot stall the main thread past SLICE_ELEMENTS.
			for (let i = limit; i < inside.length; i++) enqueue(inside[i]!, false);
		}
		if (head * 2 >= queue.length) {
			// (what the slices read goes, once it is half the queue)
			queue = queue.slice(head);
			head = 0;
		}
		if (queue.length) arm();
		if (generic) ask();
		if (hadAdded) replacer?.scan();
		if (hadAdded || drainedAny) armProcedural();
	};
	const arm = () => {
		if (armed) return;
		armed = true;
		later(drain, first ? FIRST_BATCH_MS : BATCH_MS);
		first = false;
	};
	const observer = new natives.Observer((records) => {
		if (!generic && !filters.length && !replacer) return;
		let dirty = false;
		for (const record of records) {
			if (!generic && sawAdded) break;
			if (Reflect.apply(natives.recordType, record, []) === 'attributes') {
				if (generic) {
					enqueue(
						Reflect.apply(natives.recordTarget, record, []) as Element,
						false,
					);
					dirty = true;
				}
			} else {
				const addedNodes = Reflect.apply(natives.recordAdded, record, []);
				const len = Reflect.apply(
					natives.listLength,
					addedNodes,
					[],
				) as number;
				for (let i = 0; i < len; i++) {
					const added = (addedNodes as ArrayLike<Node>)[i];
					if (Reflect.apply(natives.nodeType, added, []) === 1) {
						sawAdded = true;
						dirty = true;
						if (generic) enqueue(added as Element, true);
						else break;
					}
				}
			}
		}
		if (dirty) arm();
	});
	syncObserve = () => {
		if (!enabled || (!generic && !filters.length && !replacer)) {
			Reflect.apply(natives.disconnect, observer, []);
			return;
		}
		Reflect.apply(natives.observe, observer, [
			document,
			generic
				? {
						childList: true,
						subtree: true,
						attributes: true,
						attributeFilter: ['class', 'id'],
					}
				: { childList: true, subtree: true },
		]);
	};
	syncObserve();

	// Release the MutationObserver, ad replacer, and entangled ADBLOCK_PORT
	// when the document leaves for good so Gecko's cycle collector can
	// reclaim the realm instead of pinning navigated-away documents.
	const onHide = (event: Event) => {
		if (!event.isTrusted || (event as PageTransitionEvent).persisted) return;
		try {
			replacer?.destroy();
		} catch (error) {
			// ignore
		}
		replacer = null;
		try {
			Reflect.apply(natives.disconnect, observer, []);
		} catch (error) {
			// ignore
		}
		if (port) {
			const closing = port;
			port = null;
			try {
				closing.postMessage({ type: 'close' });
			} catch (error) {
				// ignore
			}
			try {
				closing.onmessage = null;
				closing.close();
			} catch (error) {
				// ignore
			}
		}
	};
	const listenHide = () =>
		Reflect.apply(natives.addEventListener, global, ['pagehide', onHide, true]);
	listenHide();

	// the scriptlets run in the document the page's markup is written to
	// (the open drops what a script registered on the window before it),
	// before the first script of the page; a document the page opens again
	// keeps its window, so they run once
	let ran = !page.script;
	addDocumentOpenListener(global, () => {
		try {
			adopt();
			syncObserve?.();
			listenHide();
		} catch (error) {
			// a document being torn down
		}
		if (ran) return;
		ran = true;
		try {
			Reflect.apply(
				client.compile([], page.script) ?? new natives.Function(page.script),
				global,
				[],
			);
		} catch (error) {
			// a scriptlet threw: the page runs without it, as natively
		}
	});
}
