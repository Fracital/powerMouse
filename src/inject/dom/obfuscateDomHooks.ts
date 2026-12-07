// Deferred DOM and CSSOM hooks for ControllerInit.obfuscateDom.
// Evaluated only when `client.config.obfuscateDom` is set (off by default for
// normal browsing tabs). Top-level code reads no browser globals (build.js
// DEFERRED_FILES rule).
import {
	deobfuscateAttrName,
	deobfuscateClassList,
	deobfuscateCSS,
	deobfuscateId,
	deobfuscateSelector,
	deobfuscateToken,
	isDataAttr,
	matchDynamicFilter,
	obfuscateAttrName,
	obfuscateClassList,
	obfuscateCSS,
	obfuscateId,
	obfuscateSelector,
	obfuscateToken,
	prepareDynamicSelector,
} from '../../domObfuscate';
import ProxyModule from '../modules/Proxy';
import type DocumentClient from './Client';
import { nativeElement } from './modules/DOMHooks';
import { markerPrefix } from './modules/MutationObserver';

const NAME_ELEMENTS = [
	'HTMLIFrameElement',
	'HTMLFormElement',
	'HTMLInputElement',
	'HTMLSelectElement',
	'HTMLTextAreaElement',
	'HTMLButtonElement',
	'HTMLAnchorElement',
	'HTMLObjectElement',
	'HTMLMapElement',
	'HTMLMetaElement',
	'HTMLFieldSetElement',
	'HTMLOutputElement',
	'HTMLParamElement',
] as const;

function camelToKebab(prop: string): string {
	return prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function kebabToCamel(attr: string): string {
	return attr.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function obfuscateDomHooks(client: DocumentClient, key: string) {
	const global = client.global as typeof globalThis & Record<string, any>;
	const proxyModule = client.getModule(ProxyModule)!;
	const prefix = markerPrefix();

	const nativeGetAttr = nativeElement.getAttribute;
	const nativeSetAttr = nativeElement.setAttribute;
	const nativeHasAttr = nativeElement.hasAttribute;
	const nativeRemoveAttr = nativeElement.removeAttribute;
	const nativeGetAttrNames = nativeElement.getAttributeNames;

	// Preserve HTML named-access on window (window[id] / window[name] / bare id)
	// when the real DOM id/name has been obfuscated. Only expose `name` for HTML
	// named-access tags so <meta name="viewport"> or <input name="q"> do not
	// pollute window.
	const NAMED_ACCESS_TAGS = new Set([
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
	const exposedNames = new Set<string>();
	const exposeNamed = (orig: string, obf: string) => {
		if (!orig || orig === obf || exposedNames.has(orig)) return;
		if (orig in global) return;
		exposedNames.add(orig);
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

	// HTML and ARIA IDREF attributes that reference an element's `id`.
	const SINGLE_IDREF_ATTRS = new Set([
		'for',
		'form',
		'list',
		'popovertarget',
		'commandfor',
		'aria-activedescendant',
		'aria-details',
		'aria-errormessage',
	]);
	const LIST_IDREF_ATTRS = new Set([
		'headers',
		'aria-labelledby',
		'aria-describedby',
		'aria-controls',
		'aria-owns',
		'aria-flowto',
	]);

	const decodeAttrValue = (name: string, value: string): string => {
		const lower = name.toLowerCase();
		if (lower === 'id' || lower === 'name' || SINGLE_IDREF_ATTRS.has(lower))
			return deobfuscateId(value, key);
		if (lower === 'class' || LIST_IDREF_ATTRS.has(lower))
			return deobfuscateClassList(value, key);
		return value;
	};

	const encodeAttrValue = (name: string, value: string): string => {
		const lower = name.toLowerCase();
		if (lower === 'id' || lower === 'name' || SINGLE_IDREF_ATTRS.has(lower))
			return obfuscateId(value, key);
		if (lower === 'class' || LIST_IDREF_ATTRS.has(lower))
			return obfuscateClassList(value, key);
		return value;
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
		return isDataAttr(lower, prefix)
			? obfuscateAttrName(lower, key, prefix)
			: name;
	};
	client.deobfuscateAttrName = (name: string) => {
		const lower = name.toLowerCase();
		return lower.startsWith('data-') ? deobfuscateAttrName(lower, key) : name;
	};

	client.obfuscateElement = (element: Element, names: string[]) => {
		for (let i = 0; i < names.length; i++) {
			const name = names[i]!;
			if (prefix && name.startsWith(prefix)) continue;
			const lower = name.toLowerCase();
			if (lower === 'id' || lower === 'name') {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateIdAndExpose(raw, lower === 'id', element);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (SINGLE_IDREF_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateId(raw, key);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (lower === 'class' || LIST_IDREF_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const obf = obfuscateClassList(raw, key);
					if (obf !== raw) Reflect.apply(nativeSetAttr, element, [name, obf]);
				}
			} else if (isDataAttr(lower, prefix)) {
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
		const names = Reflect.apply(nativeGetAttrNames, element, []) as string[];
		for (let i = 0; i < names.length; i++) {
			const name = names[i]!;
			if (prefix && name.startsWith(prefix)) continue;
			const lower = name.toLowerCase();
			if (lower === 'id' || lower === 'name' || SINGLE_IDREF_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = deobfuscateId(raw, key);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (lower === 'class' || LIST_IDREF_ATTRS.has(lower)) {
				const raw = Reflect.apply(nativeGetAttr, element, [name]) as
					string | null;
				if (raw) {
					const orig = deobfuscateClassList(raw, key);
					if (orig !== raw) Reflect.apply(nativeSetAttr, element, [name, orig]);
				}
			} else if (lower.startsWith('data-')) {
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
				if (lower === 'id' || lower === 'name') {
					args[1] = obfuscateIdAndExpose(
						String(args[1]),
						lower === 'id',
						that as Element,
					);
				} else if (SINGLE_IDREF_ATTRS.has(lower)) {
					args[1] = obfuscateId(String(args[1]), key);
				} else if (lower === 'class' || LIST_IDREF_ATTRS.has(lower)) {
					args[1] = obfuscateClassList(String(args[1]), key);
				} else if (isDataAttr(lower, prefix)) {
					args[0] = obfuscateAttrName(lower, key, prefix);
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.setAttributeNS = proxyModule.wrapFunction(
		elProto.setAttributeNS,
		(target, that, args) => {
			if (args.length >= 3 && (args[0] === null || args[0] === '')) {
				const name = String(args[1]);
				const lower = name.toLowerCase();
				if (lower === 'id' || lower === 'name') {
					args[2] = obfuscateIdAndExpose(String(args[2]));
				} else if (lower === 'class') {
					args[2] = obfuscateClassList(String(args[2]), key);
				} else if (isDataAttr(lower, prefix)) {
					args[1] = obfuscateAttrName(lower, key, prefix);
				}
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.getAttribute = proxyModule.wrapFunction(
		elProto.getAttribute,
		(target, that, args) => {
			if (args.length >= 1) {
				const name = String(args[0]);
				const lower = name.toLowerCase();
				if (isDataAttr(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					const val = Reflect.apply(target, that, [obf]) as string | null;
					if (val !== null) return val;
				}
				const val = Reflect.apply(target, that, args) as string | null;
				return typeof val === 'string' ? decodeAttrValue(lower, val) : val;
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.getAttributeNS = proxyModule.wrapFunction(
		elProto.getAttributeNS,
		(target, that, args) => {
			if (args.length >= 2 && (args[0] === null || args[0] === '')) {
				const name = String(args[1]);
				const lower = name.toLowerCase();
				if (isDataAttr(lower, prefix)) {
					const obf = obfuscateAttrName(lower, key, prefix);
					const val = Reflect.apply(target, that, [args[0], obf]) as
						string | null;
					if (val !== null) return val;
				}
				const val = Reflect.apply(target, that, args) as string | null;
				return typeof val === 'string' ? decodeAttrValue(lower, val) : val;
			}
			return Reflect.apply(target, that, args);
		},
	);

	elProto.hasAttribute = proxyModule.wrapFunction(
		elProto.hasAttribute,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (isDataAttr(lower, prefix)) {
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
				if (isDataAttr(lower, prefix)) {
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
				if (isDataAttr(lower, prefix)) {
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
				if (isDataAttr(lower, prefix)) {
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
					if (isDataAttr(lower, prefix))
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

	const attrProxyCache = new WeakMap<Attr, Attr>();
	const wrapAttr = (attr: Attr | null): Attr | null => {
		if (!attr) return null;
		let wrapped = attrProxyCache.get(attr);
		if (wrapped) return wrapped;
		wrapped = new Proxy(attr, {
			get(target, prop) {
				if (prop === 'name' || prop === 'localName' || prop === 'nodeName') {
					return deobfuscateAttrName(String(Reflect.get(target, prop)), key);
				}
				if (
					prop === 'value' ||
					prop === 'nodeValue' ||
					prop === 'textContent'
				) {
					const rawName = target.name;
					const rawVal = Reflect.get(target, prop);
					return typeof rawVal === 'string'
						? decodeAttrValue(rawName, rawVal)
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
		attrProxyCache.set(attr, wrapped);
		return wrapped;
	};

	for (const method of ['setAttributeNode', 'setAttributeNodeNS'] as const) {
		if (typeof elProto[method] !== 'function') continue;
		elProto[method] = proxyModule.wrapFunction(
			elProto[method],
			(target, that: Element, args) => {
				const attr = args[0] as Attr | undefined;
				if (attr && typeof attr.name === 'string') {
					const lower = attr.name.toLowerCase();
					if (lower === 'id' || lower === 'name') {
						attr.value = obfuscateIdAndExpose(String(attr.value));
					} else if (lower === 'class') {
						attr.value = obfuscateClassList(String(attr.value), key);
					} else if (isDataAttr(lower, prefix)) {
						const obfName = obfuscateAttrName(lower, key, prefix);
						if (obfName !== lower) {
							Reflect.apply(nativeSetAttr, that, [obfName, String(attr.value)]);
							return null;
						}
					}
				}
				return Reflect.apply(target, that, args);
			},
		);
	}

	elProto.getAttributeNode = proxyModule.wrapFunction(
		elProto.getAttributeNode,
		(target, that, args) => {
			if (args.length >= 1) {
				const lower = String(args[0]).toLowerCase();
				if (isDataAttr(lower, prefix)) {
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
		const mapProxyCache = new WeakMap<NamedNodeMap, NamedNodeMap>();
		Reflect.defineProperty(elProto, 'attributes', {
			...attrsDesc,
			get: proxyModule.wrapFunction(attrsDesc.get, (target, that, args) => {
				const map = Reflect.apply(target, that, args) as NamedNodeMap;
				let wrapped = mapProxyCache.get(map);
				if (wrapped) return wrapped;
				wrapped = new Proxy(map, {
					get(t, prop) {
						if (prop === 'getNamedItem') {
							return (name: string) => {
								const lower = String(name).toLowerCase();
								if (isDataAttr(lower, prefix)) {
									const found = t.getNamedItem(
										obfuscateAttrName(lower, key, prefix),
									);
									if (found) return wrapAttr(found);
								}
								return wrapAttr(t.getNamedItem(name));
							};
						}
						if (prop === 'removeNamedItem') {
							return (name: string) => {
								const lower = String(name).toLowerCase();
								const targetName = isDataAttr(lower, prefix)
									? obfuscateAttrName(lower, key, prefix)
									: name;
								return wrapAttr(t.removeNamedItem(targetName));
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
							if (isDataAttr(lower, prefix)) {
								const found = t.getNamedItem(
									obfuscateAttrName(lower, key, prefix),
								);
								if (found) return wrapAttr(found);
							}
							const direct = Reflect.get(t, prop);
							if (direct instanceof global.Attr) return wrapAttr(direct);
							return typeof direct === 'function' ? direct.bind(t) : direct;
						}
						const val = Reflect.get(t, prop);
						return typeof val === 'function' ? val.bind(t) : val;
					},
				});
				mapProxyCache.set(map, wrapped);
				return wrapped;
			}),
		});
	}

	// --- Reflected properties: id, className, name, window.name ---

	const idDesc = Reflect.getOwnPropertyDescriptor(elProto, 'id');
	if (idDesc?.get && idDesc.set) {
		Reflect.defineProperty(elProto, 'id', {
			...idDesc,
			get: proxyModule.wrapFunction(idDesc.get, (target, that, args) =>
				deobfuscateId(String(Reflect.apply(target, that, args)), key),
			),
			set: proxyModule.wrapFunction(idDesc.set, (target, that, args) =>
				Reflect.apply(target, that, [
					obfuscateIdAndExpose(String(args[0] ?? '')),
				]),
			),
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
			get: proxyModule.wrapFunction(desc.get, (target, that, args) =>
				deobfuscateId(String(Reflect.apply(target, that, args)), key),
			),
			set: proxyModule.wrapFunction(desc.set, (target, that, args) =>
				Reflect.apply(target, that, [
					obfuscateIdAndExpose(String(args[0] ?? '')),
				]),
			),
		});
	}

	const winNameDesc = Reflect.getOwnPropertyDescriptor(global, 'name');
	if (winNameDesc?.get && winNameDesc.set) {
		Reflect.defineProperty(global, 'name', {
			...winNameDesc,
			get: proxyModule.wrapFunction(winNameDesc.get, (target, that, args) =>
				deobfuscateId(String(Reflect.apply(target, that, args)), key),
			),
			set: proxyModule.wrapFunction(winNameDesc.set, (target, that, args) =>
				Reflect.apply(target, that, [obfuscateId(String(args[0] ?? ''), key)]),
			),
		});
	}

	// --- classList ---

	const classListDesc = Reflect.getOwnPropertyDescriptor(elProto, 'classList');
	if (classListDesc?.get) {
		const listCache = new WeakMap<DOMTokenList, DOMTokenList>();
		Reflect.defineProperty(elProto, 'classList', {
			...classListDesc,
			get: proxyModule.wrapFunction(classListDesc.get, (target, that, args) => {
				const list = Reflect.apply(target, that, args) as DOMTokenList;
				let wrapped = listCache.get(list);
				if (wrapped) return wrapped;
				// Memoize bound methods once per DOMTokenList instead of allocating
				// a fresh closure on every .add/.remove/.contains/.toggle access.
				const methods: Record<string | symbol, unknown> = {
					add: (...tokens: string[]) => {
						if (tokens.length === 1) {
							list.add(obfuscateToken(String(tokens[0]), key));
							return;
						}
						const obf: string[] = [];
						for (let i = 0; i < tokens.length; i++)
							obf.push(obfuscateToken(String(tokens[i]), key));
						list.add(...obf);
					},
					remove: (...tokens: string[]) => {
						if (tokens.length === 1) {
							list.remove(obfuscateToken(String(tokens[0]), key));
							return;
						}
						const obf: string[] = [];
						for (let i = 0; i < tokens.length; i++)
							obf.push(obfuscateToken(String(tokens[i]), key));
						list.remove(...obf);
					},
					contains: (token: string) =>
						list.contains(obfuscateToken(String(token), key)),
					toggle: (token: string, force?: boolean) =>
						force === undefined
							? list.toggle(obfuscateToken(String(token), key))
							: list.toggle(obfuscateToken(String(token), key), force),
					replace: (oldToken: string, newToken: string) =>
						list.replace(
							obfuscateToken(String(oldToken), key),
							obfuscateToken(String(newToken), key),
						),
					item: (index: number) => {
						const raw = list.item(index);
						return raw === null ? null : (deobfuscateToken(raw, key) ?? raw);
					},
					toString: () => deobfuscateClassList(list.value, key),
					values: function* () {
						for (let i = 0; i < list.length; i++) {
							const raw = list.item(i)!;
							yield deobfuscateToken(raw, key) ?? raw;
						}
					},
					entries: function* () {
						for (let i = 0; i < list.length; i++) {
							const raw = list.item(i)!;
							yield [i, deobfuscateToken(raw, key) ?? raw];
						}
					},
				};
				methods[Symbol.iterator] = methods.values;
				wrapped = new Proxy(list, {
					get(t, prop) {
						if (prop === 'value') return deobfuscateClassList(t.value, key);
						if (prop === 'forEach') {
							return (
								cb: (v: string, i: number, l: DOMTokenList) => void,
								thisArg?: unknown,
							) => {
								for (let i = 0; i < t.length; i++) {
									const raw = t.item(i)!;
									Reflect.apply(cb, thisArg, [
										deobfuscateToken(raw, key) ?? raw,
										i,
										wrapped,
									]);
								}
							};
						}
						const m = methods[prop];
						if (m !== undefined) return m;
						if (typeof prop === 'string' && /^\d+$/.test(prop)) {
							const raw = t.item(Number(prop));
							return raw === null
								? undefined
								: (deobfuscateToken(raw, key) ?? raw);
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
				});
				listCache.set(list, wrapped);
				return wrapped;
			}),
		});
	}

	// --- dataset ---

	for (const ctorName of ['HTMLElement', 'SVGElement', 'MathMLElement']) {
		const proto = global[ctorName]?.prototype;
		if (!proto) continue;
		const dsDesc = Reflect.getOwnPropertyDescriptor(proto, 'dataset');
		if (!dsDesc?.get) continue;
		const dsCache = new WeakMap<Element, DOMStringMap>();
		Reflect.defineProperty(proto, 'dataset', {
			...dsDesc,
			get: proxyModule.wrapFunction(
				dsDesc.get,
				(target, that: Element, args) => {
					const real = Reflect.apply(target, that, args) as DOMStringMap;
					let wrapped = dsCache.get(that);
					if (wrapped) return wrapped;
					const attrFor = (prop: string) =>
						obfuscateAttrName(`data-${camelToKebab(prop)}`, key, prefix);
					const dataKeys = (): string[] => {
						const names = Reflect.apply(
							nativeGetAttrNames,
							that,
							[],
						) as string[];
						const out: string[] = [];
						for (let i = 0; i < names.length; i++) {
							const n = names[i]!;
							if (prefix && n.startsWith(prefix)) continue;
							const orig = deobfuscateAttrName(n, key);
							if (orig.startsWith('data-') && orig.length > 5)
								out.push(kebabToCamel(orig.slice(5)));
						}
						return out;
					};
					wrapped = new Proxy(real, {
						get(t, prop) {
							if (typeof prop === 'symbol') {
								const v = Reflect.get(t, prop);
								return typeof v === 'function' ? v.bind(t) : v;
							}
							if (prop in Object.prototype) {
								const v: unknown = Reflect.get(t, prop);
								return typeof v === 'function' ? v.bind(t) : v;
							}
							const obfAttr = attrFor(prop);
							const val = Reflect.apply(nativeGetAttr, that, [obfAttr]) as
								string | null;
							return val === null ? undefined : val;
						},
						set(_t, prop, value) {
							if (typeof prop !== 'string') return false;
							const obfAttr = attrFor(prop);
							Reflect.apply(nativeSetAttr, that, [obfAttr, String(value)]);
							return true;
						},
						deleteProperty(_t, prop) {
							if (typeof prop !== 'string') return false;
							const obfAttr = attrFor(prop);
							Reflect.apply(nativeRemoveAttr, that, [obfAttr]);
							return true;
						},
						has(_t, prop) {
							if (typeof prop !== 'string') return false;
							return Boolean(
								Reflect.apply(nativeHasAttr, that, [attrFor(prop)]),
							);
						},
						ownKeys() {
							return dataKeys();
						},
						getOwnPropertyDescriptor(_t, prop) {
							if (typeof prop !== 'string') return undefined;
							const val = Reflect.apply(nativeGetAttr, that, [
								attrFor(prop),
							]) as string | null;
							if (val === null) return undefined;
							return {
								configurable: true,
								enumerable: true,
								writable: true,
								value: val,
							};
						},
					});
					dsCache.set(that, wrapped);
					return wrapped;
				},
			),
		});
	}

	// --- DOM Queries: getElementById, getElementsByName, getElementsByClassName ---

	const docProto = global.Document.prototype;
	const fragProto = global.DocumentFragment.prototype;

	for (const proto of [docProto, fragProto, global.ShadowRoot?.prototype]) {
		if (!proto || typeof proto.getElementById !== 'function') continue;
		proto.getElementById = proxyModule.wrapFunction(
			proto.getElementById,
			(target, that, args) => {
				if (args.length >= 1) {
					const raw = String(args[0]);
					const found = Reflect.apply(target, that, [obfuscateId(raw, key)]);
					if (found) return found;
				}
				return Reflect.apply(target, that, args);
			},
		);
	}

	docProto.getElementsByName = proxyModule.wrapFunction(
		docProto.getElementsByName,
		(target, that, args) => {
			if (args.length >= 1) {
				args[0] = obfuscateId(String(args[0]), key);
			}
			return Reflect.apply(target, that, args);
		},
	);

	for (const proto of [docProto, elProto]) {
		proto.getElementsByClassName = proxyModule.wrapFunction(
			proto.getElementsByClassName,
			(target, that, args) => {
				if (args.length >= 1) {
					args[0] = obfuscateClassList(String(args[0]), key);
				}
				return Reflect.apply(target, that, args);
			},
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
					const matched: Element[] = [];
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

	for (const method of ['matches', 'webkitMatchesSelector'] as const) {
		if (typeof elProto[method] !== 'function') continue;
		elProto[method] = proxyModule.wrapFunction(
			elProto[method],
			(target, that: Element, args) => {
				if (!args.length) return Reflect.apply(target, that, args);
				const { selector, filters } = prepareDynamicSelector(
					String(args[0]),
					key,
					prefix,
				);
				if (!Reflect.apply(target, that, [selector])) return false;
				return filters.length ? elementPassesFilters(that, filters) : true;
			},
		);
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
	const swept = new WeakSet<Element>();
	const sweepDocument = (doc: Document) => {
		try {
			const nodes = Reflect.apply(nativeDocQSA, doc, [
				'[id],[name],[class]',
			]) as NodeListOf<Element>;
			for (let i = 0; i < nodes.length; i++) {
				const el = nodes[i]!;
				if (swept.has(el)) continue;
				swept.add(el);
				const names = Reflect.apply(nativeGetAttrNames, el, []) as string[];
				client.obfuscateElement!(el, names);
			}
		} catch {
			// document detached or inert
		}
	};
	for (const method of ['write', 'writeln'] as const) {
		if (typeof docProto[method] !== 'function') continue;
		docProto[method] = proxyModule.wrapFunction(
			docProto[method],
			(target, that: Document, args) => {
				const res = Reflect.apply(target, that, args);
				if (that && typeof that === 'object') sweepDocument(that);
				return res;
			},
		);
	}

	// --- HTMLCollection / HTMLFormControlsCollection namedItem ---

	for (const ctorName of [
		'HTMLCollection',
		'HTMLFormControlsCollection',
	] as const) {
		const proto = global[ctorName]?.prototype;
		if (proto && typeof proto.namedItem === 'function') {
			proto.namedItem = proxyModule.wrapFunction(
				proto.namedItem,
				(target, that, args) => {
					if (args.length > 0 && args[0] !== null && args[0] !== undefined) {
						const raw = String(args[0]);
						const obf = obfuscateId(raw, key);
						if (obf !== raw) {
							const hit = Reflect.apply(target, that, [obf]);
							if (hit !== null && hit !== undefined) return hit;
						}
					}
					return Reflect.apply(target, that, args);
				},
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
				get: proxyModule.wrapFunction(forDesc.get, (target, that, args) =>
					deobfuscateId(String(Reflect.apply(target, that, args)), key),
				),
				set: proxyModule.wrapFunction(forDesc.set, (target, that, args) =>
					Reflect.apply(target, that, [
						obfuscateId(String(args[0] ?? ''), key),
					]),
				),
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
}
