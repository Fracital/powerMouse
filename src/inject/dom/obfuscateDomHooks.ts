// Deferred DOM and CSSOM hooks for ControllerInit.obfuscateDom.
// Evaluated once per browsing context group (cached on groupClient) and
// invoked for each frame with that frame's own ProxyModule and native DOM
// snapshots so child frames pay zero bytecode compilation cost. Top-level
// code reads no browser globals (build.js DEFERRED_FILES rule).
import {
	deobfuscateAttrName,
	deobfuscateClassList,
	deobfuscateCSS,
	deobfuscateExportParts,
	deobfuscateHTMLTags,
	deobfuscateId,
	deobfuscateSelector,
	deobfuscateTagName,
	deobfuscateToken,
	isObfuscatedAttrName,
	matchDynamicFilter,
	obfuscateAttrName,
	obfuscateClassList,
	obfuscateCSS,
	obfuscateExportParts,
	obfuscateHTMLTags,
	obfuscateId,
	obfuscateSelector,
	obfuscateTagName,
	obfuscateToken,
	prepareDynamicSelector,
} from '../../domObfuscate';
import type ProxyModule from '../modules/Proxy';
import type DocumentClient from './Client';
import type { nativeElement, nativeNode } from './modules/DOMHooks';

export interface ObfuscateDomEnv {
	proxyModule: ProxyModule;
	nativeElement: typeof nativeElement;
	nativeNode: typeof nativeNode;
	prefix: string;
}

const NAME_ELEMENTS = [
	'HTMLIFrameElement',
	'HTMLFrameElement',
	'HTMLSlotElement',
] as const;

const SENSITIVE_META_KEYS = new Set([
	'description',
	'keywords',
	'application-name',
	'apple-mobile-web-app-title',
	'og:site_name',
	'og:title',
	'og:url',
	'og:description',
	'twitter:site',
	'twitter:title',
	'twitter:description',
]);

const SVG_URL_ATTRS = new Set([
	'fill',
	'stroke',
	'clip-path',
	'mask',
	'filter',
	'marker-start',
	'marker-mid',
	'marker-end',
]);

function transformSvgUrlAttr(
	val: string,
	key: string,
	encode: boolean,
): string {
	if (!val.includes('#')) return val;
	return val.replace(
		/url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/gi,
		(_m, q: string, id: string) =>
			`url(${q}#${encode ? obfuscateId(id, key) : deobfuscateId(id, key)}${q})`,
	);
}

function camelToKebab(prop: string): string {
	return prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function kebabToCamel(attr: string): string {
	return attr.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

let namedAccessTags: Set<string> | null = null;
let singleIdrefAttrs: Set<string> | null = null;
let listIdrefAttrs: Set<string> | null = null;
let attrValueKinds: Map<string, number> | null = null;

function getAttrSets() {
	namedAccessTags ??= new Set([
		'A',
		'APPLET',
		'AREA',
		'EMBED',
		'FORM',
		'FRAMESET',
		'IFRAME',
		'IMG',
		'OBJECT',
	]);
	singleIdrefAttrs ??= new Set([
		'form',
		'list',
		'popovertarget',
		'commandfor',
		'aria-activedescendant',
		'aria-details',
		'aria-errormessage',
	]);
	listIdrefAttrs ??= new Set([
		'for',
		'headers',
		'aria-labelledby',
		'aria-describedby',
		'aria-controls',
		'aria-owns',
		'aria-flowto',
	]);
	if (!attrValueKinds) {
		attrValueKinds = new Map<string, number>();
		attrValueKinds.set('id', 1);
		attrValueKinds.set('name', 1);
		attrValueKinds.set('slot', 1);
		for (const a of singleIdrefAttrs) attrValueKinds.set(a, 1);
		attrValueKinds.set('class', 2);
		attrValueKinds.set('part', 2);
		for (const a of listIdrefAttrs) attrValueKinds.set(a, 2);
		attrValueKinds.set('exportparts', 3);
	}
	return { namedAccessTags, singleIdrefAttrs, listIdrefAttrs, attrValueKinds };
}

const NATIVE_FN_RE = /^function\s+\w*\s*\(\)\s*\{\s*\[native code\]\s*\}$/;

/**
 * Grabs pristine, unhooked Element.prototype.attachShadow and shadowRoot
 * handles from a fresh, immediately removed about:blank iframe realm so
 * STomp's closed shadow roots bypass any pre-existing attachShadow/shadowRoot
 * monkey-patch installed on the main realm before STomp initialized.
 */
let acquiringShadow = false;

function acquirePristineShadow(
	global: typeof globalThis & Record<string, any>,
	nodeNatives: typeof nativeNode,
) {
	if (acquiringShadow) return null;
	acquiringShadow = true;
	let frame: HTMLIFrameElement | null = null;
	try {
		const doc = global.document as Document | undefined;
		const root = doc?.documentElement;
		if (!doc || !root) return null;
		const create = global.Document.prototype.createElement;
		const append = nodeNatives.appendChild;
		const remove = nodeNatives.removeChild;
		const contentWin = Reflect.getOwnPropertyDescriptor(
			global.HTMLIFrameElement.prototype,
			'contentWindow',
		)?.get;
		if (!create || !append || !remove || !contentWin) return null;
		frame = Reflect.apply(create, doc, ['iframe']) as HTMLIFrameElement;
		frame.style.display = 'none';
		Reflect.apply(append, root, [frame]);
		const freshWin = Reflect.apply(contentWin, frame, []) as
			(typeof globalThis & Record<string, any>) | null;
		if (!freshWin) return null;
		const freshToString = freshWin.Function?.prototype?.toString as
			(() => string) | undefined;
		const freshAttach = freshWin.Element?.prototype?.attachShadow as
			typeof Element.prototype.attachShadow | undefined;
		const freshShadowGet = Reflect.getOwnPropertyDescriptor(
			freshWin.Element?.prototype ?? {},
			'shadowRoot',
		)?.get as (() => ShadowRoot | null) | undefined;
		const isNative = (fn: unknown): fn is Function =>
			typeof fn === 'function' &&
			typeof freshToString === 'function' &&
			NATIVE_FN_RE.test(Reflect.apply(freshToString, fn, []));
		return {
			attachShadow: isNative(freshAttach) ? freshAttach : null,
			shadowRootGet: isNative(freshShadowGet) ? freshShadowGet : null,
		};
	} catch {
		return null;
	} finally {
		if (frame && frame.parentNode) {
			try {
				Reflect.apply(nodeNatives.removeChild, frame.parentNode, [frame]);
			} catch {
				// already detached
			}
		}
		acquiringShadow = false;
	}
}

export function obfuscateDomHooks(
	client: DocumentClient,
	key: string,
	env: ObfuscateDomEnv,
) {
	const global = client.global as typeof globalThis & Record<string, any>;
	const {
		proxyModule,
		nativeElement: elNatives,
		nativeNode: nodeNatives,
		prefix,
	} = env;

	const nativeGetAttr = elNatives.getAttribute;
	const nativeSetAttr = elNatives.setAttribute;
	const nativeHasAttr = elNatives.hasAttribute;
	const nativeRemoveAttr = elNatives.removeAttribute;
	const nativeGetAttrNames = elNatives.getAttributeNames;

	// Acquire clean iframe-realm ShadowRoot handles once per browsing context
	// group (cached on groupClient) so child frames never spawn a detached
	// about:blank realm (which retains ~500 KB of V8 context per frame).
	const group = client.groupClient as unknown as Record<string, any>;
	if (!('__pristineShadow' in group)) {
		group.__pristineShadow = acquirePristineShadow(global, nodeNatives);
	}
	const pristine = group.__pristineShadow as ReturnType<
		typeof acquirePristineShadow
	>;
	if (pristine?.attachShadow) {
		let sealedHosts: WeakSet<Element> | null = null;
		const cleanAttach = pristine.attachShadow;
		const cleanShadowGet = pristine.shadowRootGet;
		client.pristineAttachShadow = function (
			this: Element,
			init: ShadowRootInit,
		) {
			if (init && init.mode === 'closed')
				(sealedHosts ??= new WeakSet()).add(this);
			return Reflect.apply(cleanAttach, this, [init]) as ShadowRoot;
		};
		// Re-anchor Element.prototype.attachShadow on the pristine iframe handle
		// so pre-existing main-realm patches cannot observe or hijack shadow roots.
		const attachDesc = Reflect.getOwnPropertyDescriptor(
			global.Element.prototype,
			'attachShadow',
		);
		if (attachDesc && attachDesc.configurable !== false) {
			Reflect.defineProperty(global.Element.prototype, 'attachShadow', {
				...attachDesc,
				value: proxyModule.wrapFunction(
					cleanAttach,
					(target, that: Element, args) => {
						if (
							sealedHosts &&
							that &&
							typeof that === 'object' &&
							sealedHosts.has(that)
						) {
							throw new global.DOMException(
								"Failed to execute 'attachShadow' on 'Element': Shadow root cannot be created on a host which already hosts a shadow tree.",
								'NotSupportedError',
							);
						}
						return Reflect.apply(target, that, args);
					},
				),
			});
		}
		if (cleanShadowGet) {
			const shadowDesc = Reflect.getOwnPropertyDescriptor(
				global.Element.prototype,
				'shadowRoot',
			);
			if (shadowDesc && shadowDesc.configurable !== false) {
				Reflect.defineProperty(global.Element.prototype, 'shadowRoot', {
					...shadowDesc,
					get: proxyModule.wrapFunction(
						cleanShadowGet,
						(target, that: Element, args) => {
							if (
								sealedHosts &&
								that &&
								typeof that === 'object' &&
								sealedHosts.has(that)
							)
								return null;
							return Reflect.apply(target, that, args);
						},
					),
				});
			}
		}
	}

	// Preserve HTML named-access on window (window[id] / window[name] / bare id)
	// when the real DOM id/name has been obfuscated. Only expose `name` for HTML
	// named-access tags so <meta name="viewport"> or <input name="q"> do not
	// pollute window.
	const {
		namedAccessTags: NAMED_ACCESS_TAGS,
		singleIdrefAttrs: SINGLE_IDREF_ATTRS,
		listIdrefAttrs: LIST_IDREF_ATTRS,
		attrValueKinds: ATTR_VALUE_KINDS,
	} = getAttrSets();
	const MAX_EXPOSED_NAMES = 256;
	let exposedNames: Set<string> | null = null;
	const exposeNamed = (orig: string, obf: string) => {
		if (!orig || orig === obf || orig.length > 64) return;
		if (exposedNames) {
			if (exposedNames.has(orig) || exposedNames.size >= MAX_EXPOSED_NAMES)
				return;
		}
		if (orig in global) return;
		(exposedNames ??= new Set()).add(orig);
		try {
			Reflect.defineProperty(global, orig, {
				configurable: true,
				enumerable: false,
				get() {
					return global[obf];
				},
				set(value: unknown) {
					Reflect.defineProperty(global, orig, {
						configurable: true,
						enumerable: true,
						writable: true,
						value,
					});
				},
			});
		} catch {
			// non-configurable or reserved name
		}
	};

	const obfuscateIdAndExpose = (
		raw: string,
		isId = true,
		el?: Element | null,
	): string => {
		if (!raw) return raw;
		const obf = obfuscateId(raw, key);
		if (
			obf !== raw &&
			(isId || !el || NAMED_ACCESS_TAGS.has(el.tagName?.toUpperCase?.() || ''))
		) {
			exposeNamed(raw, obf);
		}
		return obf;
	};

	const decodeAttrValueLower = (
		lower: string,
		value: string,
		el?: unknown,
	): string => {
		if (!value) return value;
		const kind = ATTR_VALUE_KINDS.get(lower);
		if (kind !== undefined) {
			if (kind === 1) return deobfuscateId(value, key);
			if (kind === 2) return deobfuscateClassList(value, key);
			return deobfuscateExportParts(value, key);
		}
		if (
			(lower === 'href' || lower === 'xlink:href') &&
			value.length > 1 &&
			value.charCodeAt(0) === 35 &&
			(el as Element | undefined)?.namespaceURI === 'http://www.w3.org/2000/svg'
		) {
			return `#${deobfuscateId(value.slice(1), key)}`;
		}
		if (SVG_URL_ATTRS.has(lower) && value.includes('#')) {
			return transformSvgUrlAttr(value, key, false);
		}
		return value;
	};

	const decodeAttrValue = (name: string, value: string): string =>
		decodeAttrValueLower(name.toLowerCase(), value);

	const encodeAttrValue = (name: string, value: string): string => {
		if (!value) return value;
		const kind = ATTR_VALUE_KINDS.get(name.toLowerCase());
		if (kind === undefined) return value;
		if (kind === 1) return obfuscateId(value, key);
		if (kind === 2) return obfuscateClassList(value, key);
		return obfuscateExportParts(value, key);
	};

	// Deterministic, reversible encoding for head metadata (<meta> content and
	// <script type="application/ld+json"> text) so it survives pageStream
	// serialization and cloneNode with zero WeakMap overhead and zero extra DOM
	// attributes.
	const tcDesc = Reflect.getOwnPropertyDescriptor(
		global.Node.prototype,
		'textContent',
	);
	const nativeTextGet = tcDesc?.get;
	const nativeTextSet = tcDesc?.set;
	const metaProto = global.HTMLMetaElement?.prototype ?? null;
	const scriptProto = global.HTMLScriptElement?.prototype ?? null;
	const iframeProto = global.HTMLIFrameElement?.prototype ?? null;
	const frameProto = global.HTMLFrameElement?.prototype ?? null;
	const slotProto = global.HTMLSlotElement?.prototype ?? null;

	const isFastObfNameEl = (el: unknown): boolean => {
		if (!el || typeof el !== 'object') return false;
		const p = Reflect.getPrototypeOf(el);
		return (
			(iframeProto !== null && p === iframeProto) ||
			(frameProto !== null && p === frameProto) ||
			(slotProto !== null && p === slotProto)
		);
	};
	const isSensitiveMeta = (el: unknown): boolean => {
		if (
			!el ||
			typeof el !== 'object' ||
			!metaProto ||
			Reflect.getPrototypeOf(el) !== metaProto
		)
			return false;
		const k = (
			(Reflect.apply(nativeGetAttr, el, ['name']) as string | null) ||
			(Reflect.apply(nativeGetAttr, el, ['property']) as string | null) ||
			''
		)
			.trim()
			.toLowerCase();
		return SENSITIVE_META_KEYS.has(k);
	};
	const isJsonLdScript = (el: unknown): boolean => {
		if (
			!el ||
			typeof el !== 'object' ||
			!scriptProto ||
			Reflect.getPrototypeOf(el) !== scriptProto
		)
			return false;
		const t = (
			(Reflect.apply(nativeGetAttr, el, ['type']) as string | null) || ''
		)
			.trim()
			.toLowerCase();
		return t === 'application/ld+json';
	};
	const encodeJsonLd = (raw: string): string => {
		const trimmed = raw.trim();
		if (!trimmed) return raw;
		if (trimmed.startsWith('{"_":"') && trimmed.endsWith('"}')) {
			const inner = trimmed.slice(6, -2);
			if (deobfuscateToken(inner, key) !== null) return raw;
		}
		return `{"_":"${obfuscateToken(raw, key)}"}`;
	};
	const decodeJsonLd = (raw: string): string => {
		const trimmed = raw.trim();
		if (trimmed.startsWith('{"_":"') && trimmed.endsWith('"}')) {
			const decoded = deobfuscateToken(trimmed.slice(6, -2), key);
			if (decoded !== null) return decoded;
		}
		return raw;
	};

	// --- Client hooks used by DOMContentHooks, DOMHooks, CSSOM, Adblock ---

	client.obfuscateCSS = (css: string) => obfuscateCSS(css, key, prefix);
	client.deobfuscateCSS = (css: string) => deobfuscateCSS(css, key);
	client.obfuscateSelector = (sel: string) =>
		obfuscateSelector(sel, key, prefix);
	client.deobfuscateAttr = (name: string, value: string) =>
		decodeAttrValue(name, value);
	client.obfuscateAttrName = (name: string) => {
		const lower = name.toLowerCase();
		return isObfuscatedAttrName(lower, prefix)
			? obfuscateAttrName(lower, key, prefix)
			: name;
	};
	client.deobfuscateAttrName = (name: string) => {
		const lower = name.toLowerCase();
		return deobfuscateAttrName(lower, key);
	};
	client.obfuscateHTMLTags = (
		html: string,
		state?: { rawTag: string | null },
	) => obfuscateHTMLTags(html, key, state);
	client.deobfuscateHTMLTags = (html: string) => deobfuscateHTMLTags(html, key);
	client.obfuscateTagName = (tag: string) => obfuscateTagName(tag, key);
	client.deobfuscateTagName = (tag: string) => deobfuscateTagName(tag, key);
	client.obfuscateId = (id: string) => obfuscateId(id, key);

	const obfuscatedElements = new WeakSet<Element>();

	client.obfuscateElement = (element: Element, names: string[]) => {
		if (!names.length || obfuscatedElements.has(element)) return;
		obfuscatedElements.add(element);
		const proto = Reflect.getPrototypeOf(element);
		if (metaProto && proto === metaProto && isSensitiveMeta(element)) {
			const rawContent = Reflect.apply(nativeGetAttr, element, ['content']) as
				string | null;
			if (rawContent) {
				const obf = obfuscateId(rawContent, key);
				if (obf !== rawContent)
					Reflect.apply(nativeSetAttr, element, ['content', obf]);
			}
		} else if (
			scriptProto &&
			proto === scriptProto &&
			isJsonLdScript(element) &&
			nativeTextGet &&
			nativeTextSet
		) {
			const rawText = Reflect.apply(nativeTextGet, element, []) as string;
			if (rawText) {
				const obf = encodeJsonLd(rawText);
				if (obf !== rawText) Reflect.apply(nativeTextSet, element, [obf]);
			}
		}
		for (let i = 0; i < names.length; i++) {
			const name = names[i]!;
			if (prefix && name.startsWith(prefix)) continue;
			const lower = name.toLowerCase();
			if (lower === 'id' || (lower === 'name' && isFastObfNameEl(element))) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateIdAndExpose(raw, lower === 'id', element);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (
				(lower === 'href' || lower === 'xlink:href') &&
				element.namespaceURI === 'http://www.w3.org/2000/svg'
			) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw && raw.length > 1 && raw[0] === '#') {
					const obf = `#${obfuscateId(raw.slice(1), key)}`;
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (SVG_URL_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = transformSvgUrlAttr(raw, key, true);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (lower === 'slot' || SINGLE_IDREF_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateId(raw, key);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (
				lower === 'class' ||
				lower === 'part' ||
				LIST_IDREF_ATTRS.has(lower)
			) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateClassList(raw, key);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (lower === 'exportparts') {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateExportParts(raw, key);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (isObfuscatedAttrName(lower, prefix)) {
				const obfName = obfuscateAttrName(lower, key, prefix);
				if (obfName !== lower) {
					const raw = Reflect.apply(nativeGetAttr, element, [name]) as
						string | null;
					if (raw !== null) {
						Reflect.apply(nativeSetAttr, element, [obfName, raw]);
						Reflect.apply(nativeRemoveAttr, element, [name]);
					}
				}
			}
		}
	};

	client.deobfuscateElement = (element: Element) => {
		obfuscatedElements.delete(element);
		if (isSensitiveMeta(element)) {
			const rawContent = Reflect.apply(nativeGetAttr, element, ['content']) as
				string | null;
			if (rawContent) {
				const orig = deobfuscateId(rawContent, key);
				if (orig !== rawContent)
					Reflect.apply(nativeSetAttr, element, ['content', orig]);
			}
		} else if (isJsonLdScript(element) && nativeTextGet && nativeTextSet) {
			const rawText = Reflect.apply(nativeTextGet, element, []) as string;
			if (rawText) {
				const orig = decodeJsonLd(rawText);
				if (orig !== rawText) Reflect.apply(nativeTextSet, element, [orig]);
			}
		}
		const names = Reflect.apply(nativeGetAttrNames, element, []) as string[];
		for (let i = 0; i < names.length; i++) {
			const name = names[i]!;
			if (prefix && name.startsWith(prefix)) continue;
			const lower = name.toLowerCase();
			if (
				lower === 'id' ||
				(lower === 'name' && isFastObfNameEl(element)) ||
				lower === 'slot' ||
				SINGLE_IDREF_ATTRS.has(lower)
			) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = deobfuscateId(raw, key);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (
				(lower === 'href' || lower === 'xlink:href') &&
				element.namespaceURI === 'http://www.w3.org/2000/svg'
			) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw && raw.length > 1 && raw[0] === '#') {
					const orig = `#${deobfuscateId(raw.slice(1), key)}`;
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (SVG_URL_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = transformSvgUrlAttr(raw, key, false);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (
				lower === 'class' ||
				lower === 'part' ||
				LIST_IDREF_ATTRS.has(lower)
			) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = deobfuscateClassList(raw, key);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (lower === 'exportparts') {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = deobfuscateExportParts(raw, key);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else {
				const origName = deobfuscateAttrName(lower, key);
				if (origName !== lower) {
					const raw = Reflect.apply(nativeGetAttr, element, [name]) as
						string | null;
					if (raw !== null) {
						Reflect.apply(nativeSetAttr, element, [origName, raw]);
						Reflect.apply(nativeRemoveAttr, element, [name]);
					}
				}
			}
		}
	};

	// --- Element attribute methods ---

	const elProto = global.Element.prototype;

	elProto.setAttribute = proxyModule.wrapFunction(
		elProto.setAttribute,
		(target, that, args) => {
			if (args.length >= 2) {
				const name = String(args[0]);
				const lower = name.toLowerCase();
				if (lower === 'content' && isSensitiveMeta(that)) {
					args[1] = obfuscateId(String(args[1]), key);
				} else if (
					lower === 'id' ||
					(lower === 'name' && isFastObfNameEl(that))
				) {
					args[1] = obfuscateIdAndExpose(
						String(args[1]),
						lower === 'id',
						that as Element,
					);
				} else if (
					(lower === 'href' || lower === 'xlink:href') &&
					(that as Element)?.namespaceURI === 'http://www.w3.org/2000/svg'
				) {
					const s = String(args[1]);
					if (s.length > 1 && s[0] === '#') {
						args[1] = `#${obfuscateId(s.slice(1), key)}`;
					}
				} else if (SVG_URL_ATTRS.has(lower)) {
					args[1] = transformSvgUrlAttr(String(args[1]), key, true);
				} else if (lower === 'slot' || SINGLE_IDREF_ATTRS.has(lower)) {
					args[1] = obfuscateId(String(args[1]), key);
				} else if (
					lower === 'class' ||
					lower === 'part' ||
					LIST_IDREF_ATTRS.has(lower)
				) {
					args[1] = obfuscateClassList(String(args[1]), key);
				} else if (lower === 'exportparts') {
					args[1] = obfuscateExportParts(String(args[1]), key);
				} else if (isObfuscatedAttrName(lower, prefix)) {
					args[0] = obfuscateAttrName(lower, key, prefix);
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	const XLINK_NS = 'http://www.w3.org/1999/xlink';
	const SVG_NS = 'http://www.w3.org/2000/svg';

	elProto.setAttributeNS = proxyModule.wrapFunction(
		elProto.setAttributeNS,
		(target, that, args) => {
			if (args.length >= 3) {
				const ns = args[0];
				const lower = String(args[1]).toLowerCase();
				if (
					ns === XLINK_NS &&
					(lower === 'href' || lower === 'xlink:href') &&
					(that as Element)?.namespaceURI === SVG_NS
				) {
					const s = String(args[2]);
					if (s.length > 1 && s[0] === '#') {
						args[2] = `#${obfuscateId(s.slice(1), key)}`;
					}
					return Reflect.apply(target, that, args);
				}
				if (ns === null || ns === '') {
					if (lower === 'content' && isSensitiveMeta(that)) {
						args[2] = obfuscateId(String(args[2]), key);
					} else if (
						lower === 'id' ||
						(lower === 'name' && isFastObfNameEl(that))
					) {
						args[2] = obfuscateIdAndExpose(
							String(args[2]),
							lower === 'id',
							that as Element,
						);
					} else if (
						(lower === 'href' || lower === 'xlink:href') &&
						(that as Element)?.namespaceURI === SVG_NS
					) {
						const s = String(args[2]);
						if (s.length > 1 && s[0] === '#') {
							args[2] = `#${obfuscateId(s.slice(1), key)}`;
						}
					} else if (SVG_URL_ATTRS.has(lower)) {
						args[2] = transformSvgUrlAttr(String(args[2]), key, true);
					} else if (lower === 'slot' || SINGLE_IDREF_ATTRS.has(lower)) {
						args[2] = obfuscateId(String(args[2]), key);
					} else if (
						lower === 'class' ||
						lower === 'part' ||
						LIST_IDREF_ATTRS.has(lower)
					) {
						args[2] = obfuscateClassList(String(args[2]), key);
					} else if (lower === 'exportparts') {
						args[2] = obfuscateExportParts(String(args[2]), key);
					} else if (isObfuscatedAttrName(lower, prefix)) {
						args[1] = obfuscateAttrName(lower, key, prefix);
					}
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.getAttribute = proxyModule.wrapFunction(
		elProto.getAttribute,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (lower === 'content' && isSensitiveMeta(that)) {
					const val = Reflect.apply(target, that, args) as string | null;
					return typeof val === 'string' ? deobfuscateId(val, key) : val;
				}
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					const val = Reflect.apply(target, that, [obf]) as string | null;
					if (val !== null) return val;
				}
				const val = Reflect.apply(target, that, args) as string | null;
				return typeof val === 'string'
					? decodeAttrValueLower(lower, val, that)
					: val;
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.getAttributeNS = proxyModule.wrapFunction(
		elProto.getAttributeNS,
		(target, that, args) => {
			if (args.length >= 2) {
				const ns = args[0];
				const lower = String(args[1]).toLowerCase();
				if (
					ns === XLINK_NS &&
					(lower === 'href' || lower === 'xlink:href') &&
					(that as Element)?.namespaceURI === SVG_NS
				) {
					const val = Reflect.apply(target, that, args) as string | null;
					return typeof val === 'string'
						? decodeAttrValueLower(lower, val, that)
						: val;
				}
				if (ns === null || ns === '') {
					if (lower === 'content' && isSensitiveMeta(that)) {
						const val = Reflect.apply(target, that, args) as string | null;
						return typeof val === 'string' ? deobfuscateId(val, key) : val;
					}
					if (isObfuscatedAttrName(lower, prefix)) {
						const obf = obfuscateAttrName(lower, key, prefix);
						const val = Reflect.apply(target, that, [ns, obf]) as string | null;
						if (val !== null) return val;
					}
					const val = Reflect.apply(target, that, args) as string | null;
					return typeof val === 'string'
						? decodeAttrValueLower(lower, val, that)
						: val;
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.hasAttribute = proxyModule.wrapFunction(
		elProto.hasAttribute,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					if (Reflect.apply(target, that, [obf])) return true;
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.hasAttributeNS = proxyModule.wrapFunction(
		elProto.hasAttributeNS,
		(target, that, args) => {
			if (args.length >= 2 && (args[0] === null || args[0] === '')) {
				const lower = String(args[1]).toLowerCase();
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					if (Reflect.apply(target, that, [args[0], obf])) return true;
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.removeAttribute = proxyModule.wrapFunction(
		elProto.removeAttribute,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					Reflect.apply(target, that, [obf]);
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.removeAttributeNS = proxyModule.wrapFunction(
		elProto.removeAttributeNS,
		(target, that, args) => {
			if (args.length >= 2 && (args[0] === null || args[0] === '')) {
				const lower = String(args[1]).toLowerCase();
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					Reflect.apply(target, that, [args[0], obf]);
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	if (typeof elProto.toggleAttribute === 'function') {
		elProto.toggleAttribute = proxyModule.wrapFunction(
			elProto.toggleAttribute,
			(target, that, args) => {
				if (args.length >= 1) {
					const lower = String(args[0]).toLowerCase();
					if (isObfuscatedAttrName(lower, prefix))
						args[0] = obfuscateAttrName(lower, key, prefix);
				}
				return Reflect.apply(target, that, args);
			},
		);
	}

	elProto.getAttributeNames = proxyModule.wrapFunction(
		elProto.getAttributeNames,
		(target, that, args) => {
			const names = Reflect.apply(target, that, args) as string[];
			return names.map((n) => deobfuscateAttrName(n, key));
		},
	);

	// --- Attr / NamedNodeMap virtualization ---

	const attrProxyCache: WeakMap<Attr, Attr> =
		group.__attrProxyCache ?? (group.__attrProxyCache = new WeakMap());
	const proxyToAttr: WeakMap<Attr, Attr> =
		group.__proxyToAttr ?? (group.__proxyToAttr = new WeakMap());
	const unwrapAttr = (attr: Attr): Attr => proxyToAttr.get(attr) ?? attr;
	const wrapAttr = (attr: Attr | null): Attr | null => {
		if (!attr) return null;
		const raw = proxyToAttr.get(attr) ?? attr;
		let wrapped = attrProxyCache.get(raw);
		if (wrapped) return wrapped;
		wrapped = new Proxy(raw, {
			get(target, prop) {
				if (prop === 'name' || prop === 'localName' || prop === 'nodeName') {
					return deobfuscateAttrName(String(Reflect.get(target, prop)), key);
				}
				if (
					prop === 'value' ||
					prop === 'nodeValue' ||
					prop === 'textContent'
				) {
					const rawVal = Reflect.get(target, prop);
					if (!target.ownerElement) return rawVal;
					const rawName = target.name;
					return typeof rawVal === 'string'
						? decodeAttrValueLower(
								rawName.toLowerCase(),
								rawVal,
								target.ownerElement,
							)
						: rawVal;
				}
				const val = Reflect.get(target, prop);
				return typeof val === 'function' ? val.bind(target) : val;
			},
			set(target, prop, value) {
				if (
					prop === 'value' ||
					prop === 'nodeValue' ||
					prop === 'textContent'
				) {
					if (!target.ownerElement) return Reflect.set(target, prop, value);
					const rawName = target.name;
					return Reflect.set(
						target,
						prop,
						encodeAttrValue(rawName, String(value)),
					);
				}
				return Reflect.set(target, prop, value);
			},
		});
		attrProxyCache.set(raw, wrapped);
		proxyToAttr.set(wrapped, raw);
		return wrapped;
	};

	const setAttrNodeTrap = (
		target: Function,
		that: Element,
		args: unknown[],
	) => {
		const rawArg = args[0] as Attr | undefined;
		const attr = rawArg ? unwrapAttr(rawArg) : undefined;
		if (attr && typeof attr.name === 'string') {
			const lower = attr.name.toLowerCase();
			if (lower === 'id' || (lower === 'name' && isFastObfNameEl(that))) {
				attr.value = obfuscateIdAndExpose(
					String(attr.value),
					lower === 'id',
					that,
				);
			} else if (lower === 'slot' || SINGLE_IDREF_ATTRS.has(lower)) {
				attr.value = obfuscateId(String(attr.value), key);
			} else if (
				lower === 'class' ||
				lower === 'part' ||
				LIST_IDREF_ATTRS.has(lower)
			) {
				attr.value = obfuscateClassList(String(attr.value), key);
			} else if (lower === 'exportparts') {
				attr.value = obfuscateExportParts(String(attr.value), key);
			} else if (isObfuscatedAttrName(lower, prefix)) {
				const obfName = obfuscateAttrName(lower, key, prefix);
				if (obfName !== lower) {
					Reflect.apply(nativeSetAttr, that, [obfName, String(attr.value)]);
					return null;
				}
			}
			return wrapAttr(Reflect.apply(target, that, [attr]) as Attr | null);
		}
		return wrapAttr(Reflect.apply(target, that, args) as Attr | null);
	};
	for (const method of ['setAttributeNode', 'setAttributeNodeNS'] as const) {
		if (typeof elProto[method] !== 'function') continue;
		elProto[method] = proxyModule.wrapFunction(
			elProto[method],
			setAttrNodeTrap,
		);
	}
	if (typeof elProto.removeAttributeNode === 'function') {
		elProto.removeAttributeNode = proxyModule.wrapFunction(
			elProto.removeAttributeNode,
			(target, that, args) => {
				const rawArg = args[0] as Attr | undefined;
				const next = rawArg ? [unwrapAttr(rawArg)] : args;
				const removed = Reflect.apply(target, that, next) as Attr | null;
				if (removed && typeof removed.name === 'string') {
					const decoded = decodeAttrValueLower(
						removed.name.toLowerCase(),
						removed.value,
						that,
					);
					if (decoded !== removed.value) removed.value = decoded;
				}
				return wrapAttr(removed);
			},
		);
	}
	if (typeof elProto.getAttributeNodeNS === 'function') {
		elProto.getAttributeNodeNS = proxyModule.wrapFunction(
			elProto.getAttributeNodeNS,
			(target, that, args) => {
				if (args.length >= 2 && (args[0] === null || args[0] === '')) {
					const lower = String(args[1]).toLowerCase();
					if (isObfuscatedAttrName(lower, prefix)) {
						const obf = obfuscateAttrName(lower, key, prefix);
						const found = Reflect.apply(target, that, [
							args[0],
							obf,
						]) as Attr | null;
						if (found) return wrapAttr(found);
					}
				}
				return wrapAttr(Reflect.apply(target, that, args) as Attr | null);
			},
		);
	}

	elProto.getAttributeNode = proxyModule.wrapFunction(
		elProto.getAttributeNode,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (isObfuscatedAttrName(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					const found = Reflect.apply(target, that, [obf]) as Attr | null;
					if (found) return wrapAttr(found);
				}
			}
			return wrapAttr(Reflect.apply(target, that, args) as Attr | null);
		},
	);

	const attrsDesc = Reflect.getOwnPropertyDescriptor(elProto, 'attributes');
	if (attrsDesc?.get) {
		let mapProxyCache: WeakMap<NamedNodeMap, NamedNodeMap> | null = null;
		Reflect.defineProperty(elProto, 'attributes', {
			...attrsDesc,
			get: proxyModule.wrapFunction(attrsDesc.get, (target, that, args) => {
				const map = Reflect.apply(target, that, args) as NamedNodeMap;
				let wrapped = mapProxyCache?.get(map);
				if (wrapped) return wrapped;
				wrapped = new Proxy(map, {
					get(t, prop) {
						if (prop === 'getNamedItem') {
							return (name: string) => {
								const lower = String(name).toLowerCase();
								if (isObfuscatedAttrName(lower, prefix)) {
									const found = t.getNamedItem(
										obfuscateAttrName(lower, key, prefix),
									);
									if (found) return wrapAttr(found);
								}
								return wrapAttr(t.getNamedItem(name));
							};
						}
						if (prop === 'getNamedItemNS') {
							return (ns: string | null, localName: string) => {
								if (ns === null || ns === '') {
									const lower = String(localName).toLowerCase();
									if (isObfuscatedAttrName(lower, prefix)) {
										const found = t.getNamedItemNS(
											ns,
											obfuscateAttrName(lower, key, prefix),
										);
										if (found) return wrapAttr(found);
									}
								}
								return wrapAttr(t.getNamedItemNS(ns, localName));
							};
						}
						if (prop === 'setNamedItem' || prop === 'setNamedItemNS') {
							const fn = t[prop];
							return (attr: Attr) => {
								const next =
									attr && typeof attr === 'object' ? unwrapAttr(attr) : attr;
								return wrapAttr(Reflect.apply(fn, t, [next]) as Attr | null);
							};
						}
						if (prop === 'removeNamedItem') {
							return (name: string) => {
								const lower = String(name).toLowerCase();
								const targetName = isObfuscatedAttrName(lower, prefix)
									? obfuscateAttrName(lower, key, prefix)
									: name;
								return wrapAttr(t.removeNamedItem(targetName));
							};
						}
						if (prop === 'removeNamedItemNS') {
							return (ns: string | null, localName: string) => {
								const targetName =
									(ns === null || ns === '') &&
									isObfuscatedAttrName(String(localName).toLowerCase(), prefix)
										? obfuscateAttrName(
												String(localName).toLowerCase(),
												key,
												prefix,
											)
										: localName;
								return wrapAttr(t.removeNamedItemNS(ns, targetName));
							};
						}
						if (prop === 'item') {
							return (index: number) => wrapAttr(t.item(index));
						}
						if (prop === Symbol.iterator) {
							return function* () {
								for (let i = 0; i < t.length; i++) {
									const item = t.item(i);
									if (item) yield wrapAttr(item);
								}
							};
						}
						if (typeof prop === 'string') {
							if (/^\d+$/.test(prop)) return wrapAttr(t.item(Number(prop)));
							const lower = prop.toLowerCase();
							if (isObfuscatedAttrName(lower, prefix)) {
								const found = t.getNamedItem(
									obfuscateAttrName(lower, key, prefix),
								);
								if (found) return wrapAttr(found);
							}
							const direct = Reflect.get(t, prop);
							if (
								direct &&
								typeof direct === 'object' &&
								(direct as Node).nodeType === 2
							) {
								return wrapAttr(direct as Attr);
							}
							return typeof direct === 'function' ? direct.bind(t) : direct;
						}
						const val = Reflect.get(t, prop);
						return typeof val === 'function' ? val.bind(t) : val;
					},
				});
				(mapProxyCache ??= new WeakMap()).set(map, wrapped);
				return wrapped;
			}),
		});
	}

	// Wrap createAttribute / createAttributeNS so newly created Attr nodes share
	// the exact same Proxy identity as el.attributes[i] / setAttributeNode().
	for (const createAttrMethod of [
		'createAttribute',
		'createAttributeNS',
	] as const) {
		const docProtoMap = global.Document?.prototype as
			Record<string, any> | undefined;
		const origCreateAttr = docProtoMap?.[createAttrMethod];
		if (docProtoMap && typeof origCreateAttr === 'function') {
			docProtoMap[createAttrMethod] = proxyModule.wrapFunction(
				origCreateAttr,
				(target, that, args) =>
					wrapAttr(Reflect.apply(target, that, args) as Attr | null),
			);
		}
	}

	// Unwrap proxied Attr nodes passed into Document.importNode / adoptNode
	// so native WebIDL Node brand checks do not reject them.
	for (const docMethod of ['importNode', 'adoptNode'] as const) {
		const origDocMethod = global.Document?.prototype?.[docMethod];
		if (typeof origDocMethod === 'function') {
			global.Document.prototype[docMethod] = proxyModule.wrapFunction(
				origDocMethod,
				(target, that, args) => {
					const first = args[0];
					if (first && typeof first === 'object') {
						const raw = proxyToAttr.get(first as Attr);
						if (raw) {
							const next = [...args];
							next[0] = raw;
							const res = Reflect.apply(target, that, next);
							return res &&
								typeof res === 'object' &&
								(res as Node).nodeType === 2
								? wrapAttr(res as Attr)
								: res;
						}
					}
					return Reflect.apply(target, that, args);
				},
			);
		}
	}

	// --- Reflected properties: id, className, name, window.name ---

	const getIdTrap = (target: Function, that: unknown, args: unknown[]) =>
		deobfuscateId(String(Reflect.apply(target, that, args)), key);
	const setIdTrap = (target: Function, that: unknown, args: unknown[]) =>
		Reflect.apply(target, that, [obfuscateIdAndExpose(String(args[0] ?? ''))]);
	const setNameTrap = (target: Function, that: unknown, args: unknown[]) =>
		Reflect.apply(target, that, [
			obfuscateIdAndExpose(String(args[0] ?? ''), false, that as Element),
		]);
	const setRawIdTrap = (target: Function, that: unknown, args: unknown[]) =>
		Reflect.apply(target, that, [obfuscateId(String(args[0] ?? ''), key)]);

	const idDesc = Reflect.getOwnPropertyDescriptor(elProto, 'id');
	if (idDesc?.get && idDesc.set) {
		Reflect.defineProperty(elProto, 'id', {
			...idDesc,
			get: proxyModule.wrapFunction(idDesc.get, getIdTrap),
			set: proxyModule.wrapFunction(idDesc.set, setIdTrap),
		});
	}

	const classNameDesc = Reflect.getOwnPropertyDescriptor(elProto, 'className');
	if (classNameDesc?.get && classNameDesc.set) {
		Reflect.defineProperty(elProto, 'className', {
			...classNameDesc,
			get: proxyModule.wrapFunction(classNameDesc.get, (target, that, args) => {
				const val = Reflect.apply(target, that, args);
				return typeof val === 'string' ? deobfuscateClassList(val, key) : val;
			}),
			set: proxyModule.wrapFunction(classNameDesc.set, (target, that, args) =>
				Reflect.apply(target, that, [
					obfuscateClassList(String(args[0] ?? ''), key),
				]),
			),
		});
	}

	for (const ctorName of NAME_ELEMENTS) {
		const proto = global[ctorName]?.prototype;
		if (!proto) continue;
		const desc = Reflect.getOwnPropertyDescriptor(proto, 'name');
		if (!desc?.get || !desc.set) continue;
		Reflect.defineProperty(proto, 'name', {
			...desc,
			get: proxyModule.wrapFunction(desc.get, getIdTrap),
			set: proxyModule.wrapFunction(desc.set, setNameTrap),
		});
	}

	const winNameDesc = Reflect.getOwnPropertyDescriptor(global, 'name');
	if (winNameDesc?.get && winNameDesc.set) {
		Reflect.defineProperty(global, 'name', {
			...winNameDesc,
			get: proxyModule.wrapFunction(winNameDesc.get, getIdTrap),
			set: proxyModule.wrapFunction(winNameDesc.set, setRawIdTrap),
		});
	}

	// --- classList (shared Proxy handler + method table: 0 closures per element, no WeakMap ephemeron cycle) ---

	const classListDesc = Reflect.getOwnPropertyDescriptor(elProto, 'classList');
	if (classListDesc?.get) {
		const listCache = new WeakMap<DOMTokenList, DOMTokenList>();
		const proxyToList = new WeakMap<DOMTokenList, DOMTokenList>();
		const unwrapList = (self: DOMTokenList): DOMTokenList =>
			proxyToList.get(self) ?? self;
		const obfTok = (raw: string): string =>
			!raw || /[\t\n\f\r ]/.test(raw) ? raw : obfuscateToken(raw, key);
		const clMethods: Record<string | symbol, Function> = {
			add(this: DOMTokenList, ...tokens: string[]) {
				const list = unwrapList(this);
				if (tokens.length === 1) {
					list.add(obfTok(String(tokens[0])));
					return;
				}
				const obf: string[] = [];
				for (let i = 0; i < tokens.length; i++)
					obf.push(obfTok(String(tokens[i])));
				list.add(...obf);
			},
			remove(this: DOMTokenList, ...tokens: string[]) {
				const list = unwrapList(this);
				if (tokens.length === 1) {
					list.remove(obfTok(String(tokens[0])));
					return;
				}
				const obf: string[] = [];
				for (let i = 0; i < tokens.length; i++)
					obf.push(obfTok(String(tokens[i])));
				list.remove(...obf);
			},
			contains(this: DOMTokenList, token: string) {
				return unwrapList(this).contains(obfTok(String(token)));
			},
			toggle(this: DOMTokenList, token: string, force?: boolean) {
				const list = unwrapList(this);
				const obf = obfTok(String(token));
				return force === undefined ? list.toggle(obf) : list.toggle(obf, force);
			},
			replace(this: DOMTokenList, oldToken: string, newToken: string) {
				return unwrapList(this).replace(
					obfTok(String(oldToken)),
					obfTok(String(newToken)),
				);
			},
			item(this: DOMTokenList, index: number) {
				const raw = unwrapList(this).item(index);
				return raw === null ? null : (deobfuscateToken(raw, key) ?? raw);
			},
			toString(this: DOMTokenList) {
				return deobfuscateClassList(unwrapList(this).value, key);
			},
			forEach(
				this: DOMTokenList,
				cb: (v: string, i: number, l: DOMTokenList) => void,
				thisArg?: unknown,
			) {
				const list = unwrapList(this);
				for (let i = 0; i < list.length; i++) {
					const raw = list.item(i)!;
					Reflect.apply(cb, thisArg, [
						deobfuscateToken(raw, key) ?? raw,
						i,
						this,
					]);
				}
			},
			values: function* (this: DOMTokenList) {
				const list = unwrapList(this);
				for (let i = 0; i < list.length; i++) {
					const raw = list.item(i)!;
					yield deobfuscateToken(raw, key) ?? raw;
				}
			},
			entries: function* (this: DOMTokenList) {
				const list = unwrapList(this);
				for (let i = 0; i < list.length; i++) {
					const raw = list.item(i)!;
					yield [i, deobfuscateToken(raw, key) ?? raw];
				}
			},
		};
		clMethods[Symbol.iterator] = clMethods.values!;
		const classListHandler: ProxyHandler<DOMTokenList> = {
			get(t, prop) {
				if (prop === 'length') return t.length;
				if (prop === 'value') return deobfuscateClassList(t.value, key);
				const m = clMethods[prop];
				if (m !== undefined) return m;
				if (typeof prop === 'string' && prop.length > 0) {
					const c0 = prop.charCodeAt(0);
					if (c0 >= 48 && c0 <= 57 && /^\d+$/.test(prop)) {
						const raw = t.item(Number(prop));
						return raw === null
							? undefined
							: (deobfuscateToken(raw, key) ?? raw);
					}
				}
				const val = Reflect.get(t, prop);
				return typeof val === 'function' ? val.bind(t) : val;
			},
			set(t, prop, value) {
				if (prop === 'value') {
					t.value = obfuscateClassList(String(value), key);
					return true;
				}
				return Reflect.set(t, prop, value);
			},
		};
		Reflect.defineProperty(elProto, 'classList', {
			...classListDesc,
			get: proxyModule.wrapFunction(classListDesc.get, (target, that, args) => {
				const list = Reflect.apply(target, that, args) as DOMTokenList;
				let wrapped = listCache.get(list);
				if (wrapped) return wrapped;
				wrapped = new Proxy(list, classListHandler);
				listCache.set(list, wrapped);
				proxyToList.set(wrapped, list);
				return wrapped;
			}),
		});
		// Reuse the shared DOMTokenList Proxy for Element.prototype.part
		// and HTMLOutputElement.prototype.htmlFor (0 extra closures per element).
		const wrapTokenListProp = (proto: object | undefined, prop: string) => {
			if (!proto) return;
			const d = Reflect.getOwnPropertyDescriptor(proto, prop);
			if (!d?.get) return;
			Reflect.defineProperty(proto, prop, {
				...d,
				get: proxyModule.wrapFunction(d.get, (target, that, args) => {
					const list = Reflect.apply(target, that, args) as DOMTokenList;
					let wrapped = listCache.get(list);
					if (wrapped) return wrapped;
					wrapped = new Proxy(list, classListHandler);
					listCache.set(list, wrapped);
					proxyToList.set(wrapped, list);
					return wrapped;
				}),
			});
		};
		wrapTokenListProp(elProto, 'part');
		wrapTokenListProp(global.HTMLOutputElement?.prototype, 'htmlFor');
	}

	// --- SVGElement.prototype.className (SVGAnimatedString) ---
	const svgElProto = global.SVGElement?.prototype;
	if (svgElProto) {
		const svgClsDesc = Reflect.getOwnPropertyDescriptor(
			svgElProto,
			'className',
		);
		if (svgClsDesc?.get) {
			const svgClsCache = new WeakMap<SVGAnimatedString, SVGAnimatedString>();
			const svgClsHandler: ProxyHandler<SVGAnimatedString> = {
				get(t, prop) {
					if (prop === 'baseVal' || prop === 'animVal') {
						const v = Reflect.get(t, prop);
						return typeof v === 'string' ? deobfuscateClassList(v, key) : v;
					}
					const v = Reflect.get(t, prop);
					return typeof v === 'function' ? v.bind(t) : v;
				},
				set(t, prop, value) {
					if (prop === 'baseVal') {
						return Reflect.set(
							t,
							prop,
							obfuscateClassList(String(value ?? ''), key),
						);
					}
					return Reflect.set(t, prop, value);
				},
			};
			Reflect.defineProperty(svgElProto, 'className', {
				...svgClsDesc,
				get: proxyModule.wrapFunction(svgClsDesc.get, (target, that, args) => {
					const anim = Reflect.apply(target, that, args) as SVGAnimatedString;
					let wrapped = svgClsCache.get(anim);
					if (wrapped) return wrapped;
					wrapped = new Proxy(anim, svgClsHandler);
					svgClsCache.set(anim, wrapped);
					return wrapped;
				}),
			});
		}
	}

	// --- HTMLTableCellElement.prototype.headers ---
	const cellProto = global.HTMLTableCellElement?.prototype;
	if (cellProto) {
		const hdrDesc = Reflect.getOwnPropertyDescriptor(cellProto, 'headers');
		if (hdrDesc?.get && hdrDesc.set) {
			Reflect.defineProperty(cellProto, 'headers', {
				...hdrDesc,
				get: proxyModule.wrapFunction(hdrDesc.get, (target, that, args) => {
					const v = Reflect.apply(target, that, args);
					return typeof v === 'string' ? deobfuscateClassList(v, key) : v;
				}),
				set: proxyModule.wrapFunction(hdrDesc.set, (target, that, args) =>
					Reflect.apply(target, that, [
						obfuscateClassList(String(args[0] ?? ''), key),
					]),
				),
			});
		}
	}

	// --- dataset (shared Proxy handler + memoized prop->attr map: 0 closures per element) ---

	const dsCache = new WeakMap<Element, DOMStringMap>();
	const dsToEl = new WeakMap<DOMStringMap, Element>();
	const dsAttrCache = new Map<string, string>();
	const dsAttrFor = (prop: string): string => {
		let obf = dsAttrCache.get(prop);
		if (obf === undefined) {
			obf = obfuscateAttrName(`data-${camelToKebab(prop)}`, key, prefix);
			if (dsAttrCache.size < 2048) dsAttrCache.set(prop, obf);
		}
		return obf;
	};
	const dsHandler: ProxyHandler<DOMStringMap> = {
		get(t, prop) {
			if (typeof prop === 'symbol') {
				const v = Reflect.get(t, prop);
				return typeof v === 'function' ? v.bind(t) : v;
			}
			if (prop in global.Object.prototype) {
				const v: unknown = Reflect.get(t, prop);
				return typeof v === 'function' ? v.bind(t) : v;
			}
			const el = dsToEl.get(t);
			if (!el) return undefined;
			const val = Reflect.apply(nativeGetAttr, el, [dsAttrFor(prop)]) as
				string | null;
			return val === null ? undefined : val;
		},
		set(t, prop, value) {
			if (typeof prop !== 'string') return false;
			const el = dsToEl.get(t);
			if (!el) return false;
			Reflect.apply(nativeSetAttr, el, [dsAttrFor(prop), String(value)]);
			return true;
		},
		deleteProperty(t, prop) {
			if (typeof prop !== 'string') return false;
			const el = dsToEl.get(t);
			if (!el) return false;
			Reflect.apply(nativeRemoveAttr, el, [dsAttrFor(prop)]);
			return true;
		},
		has(t, prop) {
			if (typeof prop !== 'string') return false;
			const el = dsToEl.get(t);
			if (!el) return false;
			return Boolean(Reflect.apply(nativeHasAttr, el, [dsAttrFor(prop)]));
		},
		ownKeys(t) {
			const el = dsToEl.get(t);
			const out: string[] = new global.Array();
			if (!el) return out;
			const names = Reflect.apply(nativeGetAttrNames, el, []) as string[];
			for (let i = 0; i < names.length; i++) {
				const n = names[i]!;
				if (prefix && n.startsWith(prefix)) continue;
				const orig = deobfuscateAttrName(n, key);
				if (orig.startsWith('data-') && orig.length > 5)
					out.push(kebabToCamel(orig.slice(5)));
			}
			return out;
		},
		getOwnPropertyDescriptor(t, prop) {
			if (typeof prop !== 'string') return undefined;
			const el = dsToEl.get(t);
			if (!el) return undefined;
			const val = Reflect.apply(nativeGetAttr, el, [dsAttrFor(prop)]) as
				string | null;
			if (val === null) return undefined;
			return {
				configurable: true,
				enumerable: true,
				writable: true,
				value: val,
			};
		},
	};
	const datasetGetTrap = (target: Function, that: Element, args: unknown[]) => {
		const real = Reflect.apply(target, that, args) as DOMStringMap;
		let wrapped = dsCache.get(that);
		if (wrapped) return wrapped;
		dsToEl.set(real, that);
		wrapped = new Proxy(real, dsHandler);
		dsCache.set(that, wrapped);
		return wrapped;
	};
	for (const ctorName of ['HTMLElement', 'SVGElement', 'MathMLElement']) {
		const proto = global[ctorName]?.prototype;
		if (!proto) continue;
		const dsDesc = Reflect.getOwnPropertyDescriptor(proto, 'dataset');
		if (!dsDesc?.get) continue;
		Reflect.defineProperty(proto, 'dataset', {
			...dsDesc,
			get: proxyModule.wrapFunction(dsDesc.get, datasetGetTrap),
		});
	}

	// --- DOM Queries: getElementById, getElementsByName, getElementsByClassName ---

	const docProto = global.Document.prototype;
	const fragProto = global.DocumentFragment.prototype;

	const getElementByIdTrap = (
		target: Function,
		that: unknown,
		args: unknown[],
	) => {
		if (args.length >= 1) {
			const raw = String(args[0]);
			if (!raw) return null;
			const found = Reflect.apply(target, that, [obfuscateId(raw, key)]);
			if (found) return found;
		}
		return Reflect.apply(target, that, args);
	};
	for (const proto of [docProto, fragProto, global.ShadowRoot?.prototype]) {
		if (!proto || typeof proto.getElementById !== 'function') continue;
		proto.getElementById = proxyModule.wrapFunction(
			proto.getElementById,
			getElementByIdTrap,
		);
	}

	docProto.getElementsByName = proxyModule.wrapFunction(
		docProto.getElementsByName,
		(target, that, args) => {
			if (args.length >= 1) {
				const raw = String(args[0]);
				const obfList = Reflect.apply(target, that, [
					obfuscateId(raw, key),
				]) as NodeList;
				if (obfList.length > 0) return obfList;
				return Reflect.apply(target, that, [raw]);
			}
			return Reflect.apply(target, that, args);
		},
	);

	const getElementsByClassNameTrap = (
		target: Function,
		that: unknown,
		args: unknown[],
	) => {
		if (args.length >= 1) {
			args[0] = obfuscateClassList(String(args[0]), key);
		}
		return Reflect.apply(target, that, args);
	};
	for (const proto of [docProto, elProto]) {
		proto.getElementsByClassName = proxyModule.wrapFunction(
			proto.getElementsByClassName,
			getElementsByClassNameTrap,
		);
	}

	// --- Selector queries: querySelector, querySelectorAll, matches, closest ---

	const nativeElMatches = elProto.matches;
	const nativeElQSA = elProto.querySelectorAll;
	const nativeDocQSA = docProto.querySelectorAll;
	const nativeFragQSA = fragProto.querySelectorAll;

	const elementPassesFilters = (
		el: Element,
		filters: ReturnType<typeof prepareDynamicSelector>['filters'],
	): boolean => {
		for (let i = 0; i < filters.length; i++) {
			const f = filters[i]!;
			const raw = Reflect.apply(nativeGetAttr, el, [f.attr]) as string | null;
			const decoded = raw === null ? null : decodeAttrValue(f.attr, raw);
			if (!matchDynamicFilter(decoded, f)) return false;
		}
		return true;
	};

	const wrapQuerySelector = (proto: object, nativeQSA: Function) => {
		const p = proto as Record<string, any>;
		if (typeof p.querySelector === 'function') {
			p.querySelector = proxyModule.wrapFunction(
				p.querySelector,
				(target, that, args) => {
					if (!args.length) return Reflect.apply(target, that, args);
					const { selector, filters } = prepareDynamicSelector(
						String(args[0]),
						key,
						prefix,
					);
					if (!filters.length) return Reflect.apply(target, that, [selector]);
					const list = Reflect.apply(nativeQSA, that, [
						selector,
					]) as NodeListOf<Element>;
					for (let i = 0; i < list.length; i++) {
						const el = list[i]!;
						if (elementPassesFilters(el, filters)) return el;
					}
					return null;
				},
			);
		}
		if (typeof p.querySelectorAll === 'function') {
			p.querySelectorAll = proxyModule.wrapFunction(
				p.querySelectorAll,
				(target, that, args) => {
					if (!args.length) return Reflect.apply(target, that, args);
					const { selector, filters } = prepareDynamicSelector(
						String(args[0]),
						key,
						prefix,
					);
					if (!filters.length) return Reflect.apply(target, that, [selector]);
					const list = Reflect.apply(nativeQSA, that, [
						selector,
					]) as NodeListOf<Element>;
					const matched: Element[] = new global.Array();
					for (let i = 0; i < list.length; i++) {
						const el = list[i]!;
						if (elementPassesFilters(el, filters)) matched.push(el);
					}
					// Expose a NodeList-like array with item()
					Reflect.defineProperty(matched, 'item', {
						value: (idx: number) => matched[idx] ?? null,
						configurable: true,
					});
					return matched;
				},
			);
		}
	};

	wrapQuerySelector(docProto, nativeDocQSA);
	wrapQuerySelector(elProto, nativeElQSA);
	wrapQuerySelector(fragProto, nativeFragQSA);

	const matchesTrap = (target: Function, that: Element, args: unknown[]) => {
		if (!args.length) return Reflect.apply(target, that, args);
		const { selector, filters } = prepareDynamicSelector(
			String(args[0]),
			key,
			prefix,
		);
		if (!Reflect.apply(target, that, [selector])) return false;
		return filters.length ? elementPassesFilters(that, filters) : true;
	};
	for (const method of ['matches', 'webkitMatchesSelector'] as const) {
		if (typeof elProto[method] !== 'function') continue;
		elProto[method] = proxyModule.wrapFunction(elProto[method], matchesTrap);
	}

	if (typeof elProto.closest === 'function') {
		elProto.closest = proxyModule.wrapFunction(
			elProto.closest,
			(target, that: Element, args) => {
				if (!args.length) return Reflect.apply(target, that, args);
				const { selector, filters } = prepareDynamicSelector(
					String(args[0]),
					key,
					prefix,
				);
				if (!filters.length) return Reflect.apply(target, that, [selector]);
				let cur: Element | null = that;
				while (cur) {
					if (
						Reflect.apply(nativeElMatches, cur, [selector]) &&
						elementPassesFilters(cur, filters)
					)
						return cur;
					cur = cur.parentElement;
				}
				return null;
			},
		);
	}

	// Sweep elements inserted via document.write / document.writeln (e.g. GPT
	// writing raw <iframe id="google_ads_iframe_..."> tags into the parser).
	// Use nativeDocQSA (not the hooked querySelectorAll) and skip already-swept
	// elements so repeated document.write calls stay O(new) instead of O(N*M).
	let swept: WeakSet<Element> | null = null;
	const sweepDocument = (doc: Document) => {
		try {
			const nodes = Reflect.apply(nativeDocQSA, doc, [
				'[id],[name],[class]',
			]) as NodeListOf<Element>;
			if (!nodes.length) return;
			const seen = (swept ??= new WeakSet());
			for (let i = 0; i < nodes.length; i++) {
				const el = nodes[i]!;
				if (seen.has(el)) continue;
				seen.add(el);
				const names = Reflect.apply(nativeGetAttrNames, el, []) as string[];
				client.obfuscateElement!(el, names);
			}
		} catch {
			// document detached or inert
		}
	};
	const writeTrap = (target: Function, that: Document, args: unknown[]) => {
		const res = Reflect.apply(target, that, args);
		if (that && typeof that === 'object') sweepDocument(that);
		return res;
	};
	for (const method of ['write', 'writeln'] as const) {
		if (typeof docProto[method] !== 'function') continue;
		docProto[method] = proxyModule.wrapFunction(docProto[method], writeTrap);
	}

	// --- HTMLCollection / HTMLFormControlsCollection namedItem ---

	const namedItemTrap = (target: Function, that: unknown, args: unknown[]) => {
		if (args.length > 0 && args[0] !== null && args[0] !== undefined) {
			const raw = String(args[0]);
			const obf = obfuscateId(raw, key);
			if (obf !== raw) {
				const hit = Reflect.apply(target, that, [obf]);
				if (hit !== null && hit !== undefined) return hit;
			}
		}
		return Reflect.apply(target, that, args);
	};
	for (const ctorName of [
		'HTMLCollection',
		'HTMLFormControlsCollection',
	] as const) {
		const proto = global[ctorName]?.prototype;
		if (proto && typeof proto.namedItem === 'function') {
			proto.namedItem = proxyModule.wrapFunction(
				proto.namedItem,
				namedItemTrap,
			);
		}
	}

	// --- Reflected htmlFor on HTMLLabelElement ---

	const labelProto = global.HTMLLabelElement?.prototype;
	if (labelProto) {
		const forDesc = Reflect.getOwnPropertyDescriptor(labelProto, 'htmlFor');
		if (forDesc?.get && forDesc.set) {
			Reflect.defineProperty(labelProto, 'htmlFor', {
				...forDesc,
				get: proxyModule.wrapFunction(forDesc.get, getIdTrap),
				set: proxyModule.wrapFunction(forDesc.set, setRawIdTrap),
			});
		}
	}

	// --- CSSStyleRule.selectorText ---

	const styleRuleProto = global.CSSStyleRule?.prototype;
	if (styleRuleProto) {
		const selDesc = Reflect.getOwnPropertyDescriptor(
			styleRuleProto,
			'selectorText',
		);
		if (selDesc?.get && selDesc.set) {
			Reflect.defineProperty(styleRuleProto, 'selectorText', {
				...selDesc,
				get: proxyModule.wrapFunction(selDesc.get, (target, that, args) =>
					deobfuscateSelector(String(Reflect.apply(target, that, args)), key),
				),
				set: proxyModule.wrapFunction(selDesc.set, (target, that, args) =>
					Reflect.apply(target, that, [
						obfuscateSelector(String(args[0] ?? ''), key, prefix),
					]),
				),
			});
		}
	}

	// --- Custom element tag randomization (yt-icon, ytd-*, etc.) ---

	const ceProto = global.CustomElementRegistry?.prototype as unknown as
		Record<string, unknown> | undefined;
	if (ceProto) {
		const wrappedAcc = new WeakSet<Function>();
		if (typeof ceProto.define === 'function') {
			ceProto.define = proxyModule.wrapFunction(
				ceProto.define,
				(target, that, args) => {
					if (args.length > 0 && typeof args[0] === 'string') {
						const nextArgs = [...args];
						nextArgs[0] = obfuscateTagName(args[0], key);
						const ctor = args[1] as
							| (Function & {
									observedAttributes?: Iterable<string>;
									prototype?: Record<string, unknown>;
							  })
							| undefined;
						if (typeof ctor === 'function') {
							const acc = ctor.prototype?.attributeChangedCallback;
							if (typeof acc === 'function' && !wrappedAcc.has(acc)) {
								const wrapped = function (
									this: Element,
									attrName: string,
									oldValue: string | null,
									newValue: string | null,
									namespace?: string | null,
								) {
									const origName = deobfuscateAttrName(String(attrName), key);
									const lower = origName.toLowerCase();
									const decOld =
										oldValue === null
											? null
											: decodeAttrValueLower(lower, oldValue, this);
									const decNew =
										newValue === null
											? null
											: decodeAttrValueLower(lower, newValue, this);
									return Reflect.apply(acc, this, [
										origName,
										decOld,
										decNew,
										namespace,
									]);
								};
								wrappedAcc.add(acc);
								wrappedAcc.add(wrapped);
								try {
									Reflect.defineProperty(
										ctor.prototype!,
										'attributeChangedCallback',
										{
											value: wrapped,
											configurable: true,
											writable: true,
										},
									);
								} catch {
									// non-configurable
								}
							}
							let restored = false;
							let prevDesc: PropertyDescriptor | undefined;
							try {
								const rawObs = ctor.observedAttributes;
								if (rawObs && typeof rawObs[Symbol.iterator] === 'function') {
									const list = [...rawObs];
									const expanded: string[] = [];
									let changed = false;
									for (let i = 0; i < list.length; i++) {
										const a = String(list[i]);
										expanded.push(a);
										const lower = a.toLowerCase();
										if (isObfuscatedAttrName(lower, prefix)) {
											const obf = obfuscateAttrName(lower, key, prefix);
											if (obf !== lower) {
												expanded.push(obf);
												changed = true;
											}
										}
									}
									if (changed) {
										prevDesc = Reflect.getOwnPropertyDescriptor(
											ctor,
											'observedAttributes',
										);
										if (!prevDesc || prevDesc.configurable !== false) {
											Reflect.defineProperty(ctor, 'observedAttributes', {
												configurable: true,
												get: () => expanded,
											});
											restored = true;
										}
									}
								}
							} catch {
								// ignore unreadable observedAttributes
							}
							try {
								return Reflect.apply(target, that, nextArgs);
							} finally {
								if (restored) {
									if (prevDesc) {
										Reflect.defineProperty(
											ctor,
											'observedAttributes',
											prevDesc,
										);
									} else {
										Reflect.deleteProperty(ctor, 'observedAttributes');
									}
								}
							}
						}
						return Reflect.apply(target, that, nextArgs);
					}
					return Reflect.apply(target, that, args);
				},
			);
		}
		for (const method of ['get', 'whenDefined'] as const) {
			const fn = ceProto[method];
			if (typeof fn !== 'function') continue;
			ceProto[method] = proxyModule.wrapFunction(fn, (target, that, args) => {
				if (args.length > 0 && typeof args[0] === 'string') {
					const nextArgs = [...args];
					nextArgs[0] = obfuscateTagName(args[0], key);
					return Reflect.apply(target, that, nextArgs);
				}
				return Reflect.apply(target, that, args);
			});
		}
		if (typeof ceProto.getName === 'function') {
			ceProto.getName = proxyModule.wrapFunction(
				ceProto.getName,
				(target, that, args) => {
					const res = Reflect.apply(target, that, args);
					return typeof res === 'string' ? deobfuscateTagName(res, key) : res;
				},
			);
		}
	}

	// --- DOMParser.parseFromString & Document.parseHTMLUnsafe ---
	const obfuscateParsedDoc = (parsed: unknown) => {
		if (!parsed || typeof parsed !== 'object') return;
		try {
			const stack: (Document | ShadowRoot)[] = [parsed as Document];
			while (stack.length) {
				const root = stack.pop()!;
				const qsa = root.nodeType === 9 ? nativeDocQSA : nativeFragQSA;
				const els = Reflect.apply(qsa, root, ['*']) as NodeListOf<Element>;
				for (let i = 0; i < els.length; i++) {
					const el = els[i]!;
					const names = Reflect.apply(nativeGetAttrNames, el, []) as string[];
					client.obfuscateElement!(el, names);
					if (el.shadowRoot) stack.push(el.shadowRoot);
				}
			}
		} catch {
			// detached or inert
		}
	};
	const dpProto = global.DOMParser?.prototype;
	if (dpProto && typeof dpProto.parseFromString === 'function') {
		dpProto.parseFromString = proxyModule.wrapFunction(
			dpProto.parseFromString,
			(target, that, args) => {
				const type = String(args[1] ?? '');
				const isHtml = type === 'text/html' || type === 'application/xhtml+xml';
				const nextArgs =
					isHtml && typeof args[0] === 'string'
						? [obfuscateHTMLTags(args[0], key), ...args.slice(1)]
						: args;
				const doc = Reflect.apply(target, that, nextArgs);
				if (isHtml || type === 'image/svg+xml') obfuscateParsedDoc(doc);
				return doc;
			},
		);
	}
	if (typeof global.Document?.parseHTMLUnsafe === 'function') {
		global.Document.parseHTMLUnsafe = proxyModule.wrapFunction(
			global.Document.parseHTMLUnsafe,
			(target, that, args) => {
				const nextArgs =
					typeof args[0] === 'string'
						? [obfuscateHTMLTags(args[0], key), ...args.slice(1)]
						: args;
				const doc = Reflect.apply(target, that, nextArgs);
				obfuscateParsedDoc(doc);
				return doc;
			},
		);
	}

	const rewriteCreateOpts = (opts: unknown): unknown => {
		if (
			opts &&
			typeof opts === 'object' &&
			typeof (opts as { is?: unknown }).is === 'string'
		) {
			const rawIs = (opts as { is: string }).is;
			const obfIs = obfuscateTagName(rawIs, key);
			if (obfIs !== rawIs) return { ...opts, is: obfIs };
		}
		return opts;
	};

	if (typeof docProto.createElement === 'function') {
		docProto.createElement = proxyModule.wrapFunction(
			docProto.createElement,
			(target, that, args) => {
				if (args.length > 0 && args[0] !== null && args[0] !== undefined) {
					const raw = String(args[0]);
					const obf = obfuscateTagName(raw, key);
					const nextOpts =
						args.length > 1 ? rewriteCreateOpts(args[1]) : undefined;
					if (obf !== raw || (args.length > 1 && nextOpts !== args[1])) {
						return args.length > 1
							? Reflect.apply(target, that, [obf, nextOpts])
							: Reflect.apply(target, that, [obf]);
					}
				}
				return Reflect.apply(target, that, args);
			},
		);
	}

	if (typeof docProto.createElementNS === 'function') {
		docProto.createElementNS = proxyModule.wrapFunction(
			docProto.createElementNS,
			(target, that, args) => {
				const ns = args[0];
				if (
					(ns === 'http://www.w3.org/1999/xhtml' || ns === null) &&
					args.length > 1 &&
					args[1] !== null &&
					args[1] !== undefined
				) {
					const raw = String(args[1]);
					const obf = obfuscateTagName(raw, key);
					const nextOpts =
						args.length > 2 ? rewriteCreateOpts(args[2]) : undefined;
					if (obf !== raw || (args.length > 2 && nextOpts !== args[2])) {
						return args.length > 2
							? Reflect.apply(target, that, [ns, obf, nextOpts])
							: Reflect.apply(target, that, [ns, obf]);
					}
				}
				return Reflect.apply(target, that, args);
			},
		);
	}

	for (const proto of [docProto, elProto]) {
		if (!proto) continue;
		if (typeof proto.getElementsByTagName === 'function') {
			proto.getElementsByTagName = proxyModule.wrapFunction(
				proto.getElementsByTagName,
				(target, that, args) => {
					if (args.length > 0 && args[0] !== null && args[0] !== undefined) {
						const raw = String(args[0]);
						const obf = obfuscateTagName(raw, key);
						if (obf !== raw) return Reflect.apply(target, that, [obf]);
					}
					return Reflect.apply(target, that, args);
				},
			);
		}
		if (typeof proto.getElementsByTagNameNS === 'function') {
			proto.getElementsByTagNameNS = proxyModule.wrapFunction(
				proto.getElementsByTagNameNS,
				(target, that, args) => {
					if (args.length > 1 && args[1] !== null && args[1] !== undefined) {
						const raw = String(args[1]);
						const obf = obfuscateTagName(raw, key);
						if (obf !== raw) return Reflect.apply(target, that, [args[0], obf]);
					}
					return Reflect.apply(target, that, args);
				},
			);
		}
	}

	for (const prop of ['tagName', 'localName'] as const) {
		const desc = Reflect.getOwnPropertyDescriptor(elProto, prop);
		if (desc?.get) {
			Reflect.defineProperty(elProto, prop, {
				...desc,
				get: proxyModule.wrapFunction(desc.get, (target, that, args) => {
					const res = Reflect.apply(target, that, args);
					return typeof res === 'string' &&
						res.length >= 8 &&
						res.charCodeAt(2) === 45
						? deobfuscateTagName(res, key)
						: res;
				}),
			});
		}
	}

	const nodeProto = global.Node?.prototype;
	if (nodeProto) {
		const nnDesc = Reflect.getOwnPropertyDescriptor(nodeProto, 'nodeName');
		if (nnDesc?.get) {
			Reflect.defineProperty(nodeProto, 'nodeName', {
				...nnDesc,
				get: proxyModule.wrapFunction(nnDesc.get, (target, that, args) => {
					const res = Reflect.apply(target, that, args);
					return typeof res === 'string' &&
						res.length >= 8 &&
						res.charCodeAt(2) === 45
						? deobfuscateTagName(res, key)
						: res;
				}),
			});
		}
		if (tcDesc?.get && tcDesc.set) {
			Reflect.defineProperty(nodeProto, 'textContent', {
				...tcDesc,
				get: proxyModule.wrapFunction(tcDesc.get, (target, that, args) => {
					const res = Reflect.apply(target, that, args);
					if (
						typeof res === 'string' &&
						res.length >= 16 &&
						res.charCodeAt(0) === 123 &&
						res.charCodeAt(2) === 95 &&
						isJsonLdScript(that)
					) {
						return decodeJsonLd(res);
					}
					return res;
				}),
				set: proxyModule.wrapFunction(tcDesc.set, (target, that, args) => {
					if (isJsonLdScript(that)) {
						return Reflect.apply(target, that, [
							encodeJsonLd(String(args[0] ?? '')),
						]);
					}
					return Reflect.apply(target, that, args);
				}),
			});
		}
	}

	// Chrome defines own `textContent` / `innerText` on HTMLScriptElement.prototype
	// (shadowing Node.prototype.textContent); wrap those plus `text` too.
	if (scriptProto) {
		for (const prop of ['textContent', 'text', 'innerText'] as const) {
			const desc = Reflect.getOwnPropertyDescriptor(scriptProto, prop);
			if (!desc?.get || !desc.set) continue;
			Reflect.defineProperty(scriptProto, prop, {
				...desc,
				get: proxyModule.wrapFunction(desc.get, (target, that, args) => {
					const res = Reflect.apply(target, that, args);
					if (
						typeof res === 'string' &&
						res.length >= 16 &&
						res.charCodeAt(0) === 123 &&
						res.charCodeAt(2) === 95 &&
						isJsonLdScript(that)
					) {
						return decodeJsonLd(res);
					}
					return res;
				}),
				set: proxyModule.wrapFunction(desc.set, (target, that, args) => {
					if (isJsonLdScript(that)) {
						return Reflect.apply(target, that, [
							encodeJsonLd(String(args[0] ?? '')),
						]);
					}
					return Reflect.apply(target, that, args);
				}),
			});
		}
	}

	// --- Reflected Element.slot, HTMLMetaElement.content, MediaSession.metadata ---

	const slotDesc = Reflect.getOwnPropertyDescriptor(elProto, 'slot');
	if (slotDesc?.get && slotDesc.set) {
		Reflect.defineProperty(elProto, 'slot', {
			...slotDesc,
			get: proxyModule.wrapFunction(slotDesc.get, getIdTrap),
			set: proxyModule.wrapFunction(slotDesc.set, setRawIdTrap),
		});
	}

	if (metaProto) {
		const contentDesc = Reflect.getOwnPropertyDescriptor(metaProto, 'content');
		if (contentDesc?.get && contentDesc.set) {
			Reflect.defineProperty(metaProto, 'content', {
				...contentDesc,
				get: proxyModule.wrapFunction(contentDesc.get, (target, that, args) => {
					const res = Reflect.apply(target, that, args);
					if (typeof res === 'string' && isSensitiveMeta(that)) {
						return deobfuscateId(res, key);
					}
					return res;
				}),
				set: proxyModule.wrapFunction(contentDesc.set, (target, that, args) => {
					if (isSensitiveMeta(that)) {
						return Reflect.apply(target, that, [
							obfuscateId(String(args[0] ?? ''), key),
						]);
					}
					return Reflect.apply(target, that, args);
				}),
			});
		}
	}

	const msProto = global.MediaSession?.prototype;
	if (msProto) {
		const msMetaDesc = Reflect.getOwnPropertyDescriptor(msProto, 'metadata');
		if (msMetaDesc?.get && msMetaDesc.set) {
			const msMetaMap = new WeakMap<object, unknown>();
			Reflect.defineProperty(msProto, 'metadata', {
				...msMetaDesc,
				get: proxyModule.wrapFunction(msMetaDesc.get, (target, that, args) => {
					if (that && msMetaMap.has(that as object)) {
						return msMetaMap.get(that as object);
					}
					return Reflect.apply(target, that, args);
				}),
				set: proxyModule.wrapFunction(msMetaDesc.set, (target, that, args) => {
					if (that) msMetaMap.set(that as object, args[0] ?? null);
					// Pass null to the real browser MediaSession so Chrome/OS/extensions
					// do not receive the proxied video's title, channel, or artwork URL.
					return Reflect.apply(target, that, [null]);
				}),
			});
		}
	}
}
