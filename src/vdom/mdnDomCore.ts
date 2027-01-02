// Spec-faithful virtual DOM Core APIs matching MDN BCD member lists.
// Pure TypeScript, zero side effects on import, strict per-document isolation.

import {
	parseHTMLDocument,
	parseHTMLFragment,
	serializeChildren,
	VirtualComment,
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualNode,
	VirtualProcessingInstruction,
	VirtualText,
} from './VirtualDOM';

// ---------------------------------------------------------------------------
// VirtualDOMException
// ---------------------------------------------------------------------------

const DOM_EXCEPTION_CODES: Record<string, number> = {
	IndexSizeError: 1,
	HierarchyRequestError: 3,
	WrongDocumentError: 4,
	InvalidCharacterError: 5,
	NoModificationAllowedError: 7,
	NotFoundError: 8,
	NotSupportedError: 9,
	InUseAttributeError: 10,
	InvalidStateError: 11,
	SyntaxError: 12,
	InvalidModificationError: 13,
	NamespaceError: 14,
	InvalidAccessError: 15,
	TypeMismatchError: 17,
	SecurityError: 18,
	NetworkError: 19,
	AbortError: 20,
	URLMismatchError: 21,
	QuotaExceededError: 22,
	TimeoutError: 23,
	InvalidNodeTypeError: 24,
	DataCloneError: 25,
};

export class VirtualDOMException extends Error {
	static readonly INDEX_SIZE_ERR = 1;
	static readonly DOMSTRING_SIZE_ERR = 2;
	static readonly HIERARCHY_REQUEST_ERR = 3;
	static readonly WRONG_DOCUMENT_ERR = 4;
	static readonly INVALID_CHARACTER_ERR = 5;
	static readonly NO_DATA_ALLOWED_ERR = 6;
	static readonly NO_MODIFICATION_ALLOWED_ERR = 7;
	static readonly NOT_FOUND_ERR = 8;
	static readonly NOT_SUPPORTED_ERR = 9;
	static readonly INUSE_ATTRIBUTE_ERR = 10;
	static readonly INVALID_STATE_ERR = 11;
	static readonly SYNTAX_ERR = 12;
	static readonly INVALID_MODIFICATION_ERR = 13;
	static readonly NAMESPACE_ERR = 14;
	static readonly INVALID_ACCESS_ERR = 15;
	static readonly VALIDATION_ERR = 16;
	static readonly TYPE_MISMATCH_ERR = 17;
	static readonly SECURITY_ERR = 18;
	static readonly NETWORK_ERR = 19;
	static readonly ABORT_ERR = 20;
	static readonly URL_MISMATCH_ERR = 21;
	static readonly QUOTA_EXCEEDED_ERR = 22;
	static readonly TIMEOUT_ERR = 23;
	static readonly INVALID_NODE_TYPE_ERR = 24;
	static readonly DATA_CLONE_ERR = 25;

	readonly INDEX_SIZE_ERR = 1;
	readonly DOMSTRING_SIZE_ERR = 2;
	readonly HIERARCHY_REQUEST_ERR = 3;
	readonly WRONG_DOCUMENT_ERR = 4;
	readonly INVALID_CHARACTER_ERR = 5;
	readonly NO_DATA_ALLOWED_ERR = 6;
	readonly NO_MODIFICATION_ALLOWED_ERR = 7;
	readonly NOT_FOUND_ERR = 8;
	readonly NOT_SUPPORTED_ERR = 9;
	readonly INUSE_ATTRIBUTE_ERR = 10;
	readonly INVALID_STATE_ERR = 11;
	readonly SYNTAX_ERR = 12;
	readonly INVALID_MODIFICATION_ERR = 13;
	readonly NAMESPACE_ERR = 14;
	readonly INVALID_ACCESS_ERR = 15;
	readonly VALIDATION_ERR = 16;
	readonly TYPE_MISMATCH_ERR = 17;
	readonly SECURITY_ERR = 18;
	readonly NETWORK_ERR = 19;
	readonly ABORT_ERR = 20;
	readonly URL_MISMATCH_ERR = 21;
	readonly QUOTA_EXCEEDED_ERR = 22;
	readonly TIMEOUT_ERR = 23;
	readonly INVALID_NODE_TYPE_ERR = 24;
	readonly DATA_CLONE_ERR = 25;

	readonly code: number;

	constructor(message = '', name = 'Error') {
		super(String(message));
		this.name = String(name);
		this.code = Object.prototype.hasOwnProperty.call(
			DOM_EXCEPTION_CODES,
			this.name,
		)
			? DOM_EXCEPTION_CODES[this.name]
			: 0;
		Object.setPrototypeOf(
			this,
			new.target?.prototype ?? VirtualDOMException.prototype,
		);
	}
}

// ---------------------------------------------------------------------------
// VirtualDOMRectReadOnly & VirtualDOMRect
// ---------------------------------------------------------------------------

export interface VirtualDOMRectInit {
	x?: number;
	y?: number;
	width?: number;
	height?: number;
}

export interface VirtualDOMRectJSON {
	x: number;
	y: number;
	width: number;
	height: number;
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export class VirtualDOMRectReadOnly {
	protected _x: number;
	protected _y: number;
	protected _width: number;
	protected _height: number;

	constructor(x = 0, y = 0, width = 0, height = 0) {
		this._x = Number(x);
		this._y = Number(y);
		this._width = Number(width);
		this._height = Number(height);
	}

	get x(): number {
		return this._x;
	}

	get y(): number {
		return this._y;
	}

	get width(): number {
		return this._width;
	}

	get height(): number {
		return this._height;
	}

	get top(): number {
		return Math.min(this._y, this._y + this._height);
	}

	get right(): number {
		return Math.max(this._x, this._x + this._width);
	}

	get bottom(): number {
		return Math.max(this._y, this._y + this._height);
	}

	get left(): number {
		return Math.min(this._x, this._x + this._width);
	}

	static fromRect(
		other: VirtualDOMRectInit | null = {},
	): VirtualDOMRectReadOnly {
		const o = other ?? {};
		return new VirtualDOMRectReadOnly(
			o.x ?? 0,
			o.y ?? 0,
			o.width ?? 0,
			o.height ?? 0,
		);
	}

	toJSON(): VirtualDOMRectJSON {
		return {
			x: this.x,
			y: this.y,
			width: this.width,
			height: this.height,
			top: this.top,
			right: this.right,
			bottom: this.bottom,
			left: this.left,
		};
	}
}

export class VirtualDOMRect extends VirtualDOMRectReadOnly {
	constructor(x = 0, y = 0, width = 0, height = 0) {
		super(x, y, width, height);
	}

	override get x(): number {
		return this._x;
	}

	override set x(value: number) {
		this._x = Number(value);
	}

	override get y(): number {
		return this._y;
	}

	override set y(value: number) {
		this._y = Number(value);
	}

	override get width(): number {
		return this._width;
	}

	override set width(value: number) {
		this._width = Number(value);
	}

	override get height(): number {
		return this._height;
	}

	override set height(value: number) {
		this._height = Number(value);
	}

	static override fromRect(
		other: VirtualDOMRectInit | null = {},
	): VirtualDOMRect {
		const o = other ?? {};
		return new VirtualDOMRect(o.x ?? 0, o.y ?? 0, o.width ?? 0, o.height ?? 0);
	}
}

// ---------------------------------------------------------------------------
// VirtualNodeList & VirtualHTMLCollection
// ---------------------------------------------------------------------------

function parseArrayIndex(prop: string | symbol): number {
	if (typeof prop !== 'string') return -1;
	const len = prop.length;
	if (len === 0) return -1;
	const first = prop.charCodeAt(0);
	if (first === 48) return len === 1 ? 0 : -1;
	if (first < 49 || first > 57) return -1;
	for (let i = 1; i < len; i++) {
		const code = prop.charCodeAt(i);
		if (code < 48 || code > 57) return -1;
	}
	const n = Number(prop);
	return Number.isSafeInteger(n) ? n : -1;
}

export class VirtualNodeList<
	T extends VirtualNode = VirtualNode,
> implements Iterable<T> {
	private readonly _getItems: () => readonly T[];
	[index: number]: T;

	constructor(source: readonly T[] | (() => readonly T[])) {
		this._getItems =
			typeof source === 'function' ? source : () => source.slice();

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					const items = target._getItems();
					return idx < items.length ? items[idx] : undefined;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					return idx < target._getItems().length;
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const len = target._getItems().length;
				const keys: (string | symbol)[] = [];
				for (let i = 0; i < len; i++) keys.push(String(i));
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					const items = target._getItems();
					if (idx < items.length) {
						return {
							value: items[idx],
							writable: false,
							enumerable: true,
							configurable: true,
						};
					}
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	get length(): number {
		return this._getItems().length;
	}

	item(index: number): T | null {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0) return null;
		const items = this._getItems();
		return idx < items.length ? items[idx] : null;
	}

	*entries(): IterableIterator<[number, T]> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield [i, items[i]];
		}
	}

	*keys(): IterableIterator<number> {
		const len = this._getItems().length;
		for (let i = 0; i < len; i++) {
			yield i;
		}
	}

	*values(): IterableIterator<T> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield items[i];
		}
	}

	forEach(
		callback: (value: T, key: number, parent: VirtualNodeList<T>) => void,
		thisArg?: unknown,
	): void {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			callback.call(thisArg, items[i], i, this);
		}
	}

	[Symbol.iterator](): IterableIterator<T> {
		return this.values();
	}
}

export class VirtualHTMLCollection<
	T extends VirtualElement = VirtualElement,
> implements Iterable<T> {
	private readonly _getItems: () => readonly T[];
	[index: number]: T;

	constructor(source: readonly T[] | (() => readonly T[])) {
		this._getItems =
			typeof source === 'function' ? source : () => source.slice();

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					const items = target._getItems();
					return idx < items.length ? items[idx] : undefined;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					const named = target.namedItem(prop);
					if (named !== null) return named;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					return idx < target._getItems().length;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					return target.namedItem(prop) !== null;
				}
				return Reflect.has(target, prop);
			},
		});
	}

	get length(): number {
		return this._getItems().length;
	}

	item(index: number): T | null {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0) return null;
		const items = this._getItems();
		return idx < items.length ? items[idx] : null;
	}

	namedItem(name: string): T | null {
		if (!name) return null;
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			const el = items[i];
			if (el.getAttribute('id') === name || el.getAttribute('name') === name) {
				return el;
			}
		}
		return null;
	}

	*[Symbol.iterator](): IterableIterator<T> {
		const items = this._getItems();
		for (let i = 0; i < items.length; i++) {
			yield items[i];
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualAttr & VirtualNamedNodeMap
// ---------------------------------------------------------------------------

export class VirtualAttr {
	readonly nodeType = 2;
	readonly name: string;
	readonly localName: string;
	readonly nodeName: string;
	readonly prefix: string | null;
	readonly namespaceURI: string | null;
	readonly specified = true;
	ownerElement: VirtualElement | null;
	private _value: string;

	constructor(
		name: string,
		value = '',
		ownerElement: VirtualElement | null = null,
		namespaceURI: string | null = null,
	) {
		const strName = String(name);
		const colon = strName.indexOf(':');
		this.name = strName;
		this.nodeName = strName;
		if (colon > 0) {
			this.prefix = strName.slice(0, colon);
			this.localName = strName.slice(colon + 1);
		} else {
			this.prefix = null;
			this.localName = strName;
		}
		this.namespaceURI = namespaceURI;
		this.ownerElement = ownerElement;
		this._value = String(value);
	}

	get value(): string {
		if (this.ownerElement) {
			const current = this.ownerElement.getAttribute(this.name);
			if (current !== null) return current;
		}
		return this._value;
	}

	set value(next: string) {
		const str = String(next);
		this._value = str;
		if (this.ownerElement) {
			this.ownerElement.setAttribute(this.name, str);
		}
	}

	get nodeValue(): string {
		return this.value;
	}

	set nodeValue(next: string) {
		this.value = next;
	}

	get textContent(): string {
		return this.value;
	}

	set textContent(next: string) {
		this.value = next;
	}
}

export class VirtualNamedNodeMap implements Iterable<VirtualAttr> {
	private readonly _element: VirtualElement | null;
	private readonly _attrs = new Map<string, VirtualAttr>();
	[index: number]: VirtualAttr;

	constructor(element: VirtualElement | null = null) {
		this._element = element;
		if (element) {
			this._syncFromElement();
		}

		return new Proxy(this, {
			get(target, prop, receiver) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					return target.item(idx) ?? undefined;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					const named = target.getNamedItem(prop);
					if (named !== null) return named;
				}
				return Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					return idx < target.length;
				}
				if (typeof prop === 'string' && !(prop in target)) {
					return target.getNamedItem(prop) !== null;
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const len = target.length;
				const keys: (string | symbol)[] = [];
				for (let i = 0; i < len; i++) keys.push(String(i));
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				const idx = parseArrayIndex(prop);
				if (idx >= 0) {
					const item = target.item(idx);
					if (item !== null) {
						return {
							value: item,
							writable: false,
							enumerable: true,
							configurable: true,
						};
					}
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	private _syncFromElement(): void {
		if (!this._element) return;
		const el = this._element as unknown as {
			_attrMap?: ReadonlyMap<string, string>;
			attrs?: ReadonlyMap<string, string>;
		};
		const attrMap = el._attrMap ?? el.attrs;
		if (!attrMap) return;
		if (attrMap.size === 0 && this._attrs.size === 0) return;
		if (this._attrs.size > 0) {
			for (const key of this._attrs.keys()) {
				if (!attrMap.has(key)) {
					const removed = this._attrs.get(key)!;
					removed.ownerElement = null;
					this._attrs.delete(key);
				}
			}
		}
		if (this._attrs.size !== attrMap.size) {
			for (const [k, v] of attrMap) {
				if (!this._attrs.has(k)) {
					this._attrs.set(k, new VirtualAttr(k, v, this._element));
				}
			}
		}
	}

	get length(): number {
		this._syncFromElement();
		return this._attrs.size;
	}

	item(index: number): VirtualAttr | null {
		this._syncFromElement();
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0 || idx >= this._attrs.size) {
			return null;
		}
		let i = 0;
		for (const attr of this._attrs.values()) {
			if (i === idx) return attr;
			i++;
		}
		return null;
	}

	getNamedItem(qualifiedName: string): VirtualAttr | null {
		const raw = String(qualifiedName);
		const el = this._element;
		const isHtml =
			el !== null && el.namespaceURI === 'http://www.w3.org/1999/xhtml';
		let key = raw;
		if (el !== null) {
			const attrEl = el as unknown as {
				_attrMap?: ReadonlyMap<string, string>;
				attrs?: ReadonlyMap<string, string>;
			};
			const attrMap = attrEl._attrMap ?? attrEl.attrs;
			if (attrMap) {
				let val = attrMap.get(raw);
				if (val === undefined && isHtml) {
					const lower = raw.toLowerCase();
					if (lower !== raw) {
						key = lower;
						val = attrMap.get(lower);
					}
				}
				if (val === undefined) {
					const existing = this._attrs.get(key);
					if (existing !== undefined) {
						existing.ownerElement = null;
						this._attrs.delete(key);
					}
					return null;
				}
				const existing = this._attrs.get(key);
				if (existing !== undefined) return existing;
				const created = new VirtualAttr(key, val, el);
				this._attrs.set(key, created);
				return created;
			}
		}
		this._syncFromElement();
		return this._attrs.get(key) ?? null;
	}

	getNamedItemNS(
		namespace: string | null,
		localName: string,
	): VirtualAttr | null {
		this._syncFromElement();
		const ns =
			namespace === null || namespace === undefined || namespace === ''
				? null
				: String(namespace);
		const local = String(localName);
		for (const attr of this._attrs.values()) {
			if (attr.namespaceURI === ns && attr.localName === local) {
				return attr;
			}
		}
		return null;
	}

	setNamedItem(attr: VirtualAttr): VirtualAttr | null {
		this._syncFromElement();
		if (
			this._element &&
			attr.ownerElement !== null &&
			attr.ownerElement !== this._element
		) {
			throw new VirtualDOMException(
				'The attribute is already in use by another element.',
				'InUseAttributeError',
			);
		}
		const key = this._element ? attr.name.toLowerCase() : attr.name;
		const existing = this._attrs.get(key) ?? null;
		if (existing === attr) return attr;
		const val = attr.value;
		if (existing) {
			existing.ownerElement = null;
		}
		attr.ownerElement = this._element;
		this._attrs.set(key, attr);
		if (this._element) {
			this._element.setAttribute(key, val);
		}
		return existing;
	}

	setNamedItemNS(attr: VirtualAttr): VirtualAttr | null {
		this._syncFromElement();
		if (
			this._element &&
			attr.ownerElement !== null &&
			attr.ownerElement !== this._element
		) {
			throw new VirtualDOMException(
				'The attribute is already in use by another element.',
				'InUseAttributeError',
			);
		}
		const existing = this.getNamedItemNS(attr.namespaceURI, attr.localName);
		if (existing === attr) return attr;
		const val = attr.value;
		if (existing) {
			existing.ownerElement = null;
			const oldKey = this._element
				? existing.name.toLowerCase()
				: existing.name;
			this._attrs.delete(oldKey);
		}
		const key = this._element ? attr.name.toLowerCase() : attr.name;
		attr.ownerElement = this._element;
		this._attrs.set(key, attr);
		if (this._element) {
			this._element.setAttribute(key, val);
		}
		return existing;
	}

	removeNamedItem(qualifiedName: string): VirtualAttr {
		this._syncFromElement();
		const raw = String(qualifiedName);
		const key = this._element ? raw.toLowerCase() : raw;
		const existing = this._attrs.get(key);
		if (!existing) {
			throw new VirtualDOMException(
				`Attribute '${key}' not found.`,
				'NotFoundError',
			);
		}
		const savedVal = existing.value;
		this._attrs.delete(key);
		existing.ownerElement = null;
		existing.value = savedVal;
		if (this._element) {
			this._element.removeAttribute(key);
		}
		return existing;
	}

	removeNamedItemNS(namespace: string | null, localName: string): VirtualAttr {
		this._syncFromElement();
		const ns =
			namespace === null || namespace === undefined || namespace === ''
				? null
				: String(namespace);
		const local = String(localName);
		const existing = this.getNamedItemNS(ns, local);
		if (!existing) {
			throw new VirtualDOMException(
				`Attribute '${local}' not found.`,
				'NotFoundError',
			);
		}
		return this.removeNamedItem(existing.name);
	}

	*[Symbol.iterator](): IterableIterator<VirtualAttr> {
		this._syncFromElement();
		for (const attr of this._attrs.values()) {
			yield attr;
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualShadowRoot
// ---------------------------------------------------------------------------

export interface VirtualShadowRootInit {
	mode: 'open' | 'closed';
	delegatesFocus?: boolean;
	slotAssignment?: 'named' | 'manual';
	clonable?: boolean;
	serializable?: boolean;
}

export class VirtualShadowRoot extends VirtualDocumentFragment {
	readonly mode: 'open' | 'closed';
	readonly delegatesFocus: boolean;
	readonly slotAssignment: 'named' | 'manual';
	readonly clonable: boolean;
	readonly serializable: boolean;
	readonly host: VirtualElement;

	activeElement: VirtualElement | null = null;
	adoptedStyleSheets: unknown[] = [];
	readonly styleSheets: unknown[] = [];
	readonly fullscreenElement: VirtualElement | null = null;
	readonly pictureInPictureElement: VirtualElement | null = null;
	readonly pointerLockElement: VirtualElement | null = null;

	constructor(host: VirtualElement, init: VirtualShadowRootInit) {
		const opts = init ?? ({} as VirtualShadowRootInit);
		const mode = String(opts.mode);
		if (mode !== 'open' && mode !== 'closed') {
			throw new TypeError(
				`Failed to construct 'ShadowRoot': invalid mode '${mode}'`,
			);
		}
		const doc = host.ownerDocument ?? new VirtualDocument();
		const allocId = doc.createDocumentFragment().nodeId;
		super(doc, allocId);
		this.host = host;
		this.mode = mode;
		this.delegatesFocus = Boolean(opts.delegatesFocus);
		this.slotAssignment = opts.slotAssignment === 'manual' ? 'manual' : 'named';
		this.clonable = Boolean(opts.clonable);
		this.serializable = Boolean(opts.serializable);
	}

	get innerHTML(): string {
		return serializeChildren(this);
	}

	set innerHTML(html: string) {
		while (this.childNodes.length > 0) {
			this.removeChild(this.childNodes[0]);
		}
		const fragment = parseHTMLFragment(String(html), this.ownerDocument!);
		this.appendChild(fragment);
	}

	getHTML(): string {
		return this.innerHTML;
	}

	setHTMLUnsafe(html: string): void {
		this.innerHTML = html;
	}

	getElementById(id: string): VirtualElement | null {
		const target = String(id);
		const stack: VirtualNode[] = [];
		for (let i = this.childNodes.length - 1; i >= 0; i--) {
			stack.push(this.childNodes[i]);
		}
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node instanceof VirtualElement) {
				if (node.id === target) return node;
				for (let i = node.childNodes.length - 1; i >= 0; i--) {
					stack.push(node.childNodes[i]);
				}
			}
		}
		return null;
	}

	getAnimations(): unknown[] {
		return [];
	}

	elementFromPoint(_x: number, _y: number): VirtualElement | null {
		return null;
	}

	elementsFromPoint(_x: number, _y: number): VirtualElement[] {
		return [];
	}

	getSelection(): null {
		return null;
	}
}

// ---------------------------------------------------------------------------
// VirtualRange
// ---------------------------------------------------------------------------

function nodeLength(node: VirtualNode): number {
	if (node instanceof VirtualText || node instanceof VirtualComment) {
		return node.data.length;
	}
	return node.childNodes.length;
}

function getRoot(node: VirtualNode): VirtualNode {
	let cur = node;
	while (cur.parentNode) {
		cur = cur.parentNode;
	}
	return cur;
}

function getAncestors(node: VirtualNode): VirtualNode[] {
	const chain: VirtualNode[] = [];
	let cur: VirtualNode | null = node;
	while (cur) {
		chain.push(cur);
		cur = cur.parentNode;
	}
	return chain;
}

function childIndex(node: VirtualNode): number {
	if (!node.parentNode) return -1;
	return node.parentNode.childNodes.indexOf(node);
}

/**
 * Compares two boundary points (nodeA, offsetA) and (nodeB, offsetB) within
 * the same tree. Returns -1 if A < B, 0 if A === B, 1 if A > B.
 */
function comparePoints(
	nodeA: VirtualNode,
	offsetA: number,
	nodeB: VirtualNode,
	offsetB: number,
): number {
	if (nodeA === nodeB) {
		if (offsetA === offsetB) return 0;
		return offsetA < offsetB ? -1 : 1;
	}

	const chainA = getAncestors(nodeA).reverse();
	const chainB = getAncestors(nodeB).reverse();

	// Find first divergence point from the root.
	let i = 0;
	const minLen = Math.min(chainA.length, chainB.length);
	while (i < minLen && chainA[i] === chainB[i]) {
		i++;
	}

	// One node is an ancestor of the other.
	if (i === chainA.length) {
		// nodeA is an ancestor of nodeB; compare offsetA with child index of chainB[i] in nodeA.
		const childIdx = childIndex(chainB[i]);
		return offsetA <= childIdx ? -1 : 1;
	}
	if (i === chainB.length) {
		// nodeB is an ancestor of nodeA; compare child index of chainA[i] in nodeB with offsetB.
		const childIdx = childIndex(chainA[i]);
		return childIdx < offsetB ? -1 : 1;
	}

	// Divergent branches under common parent chainA[i - 1].
	const idxA = childIndex(chainA[i]);
	const idxB = childIndex(chainB[i]);
	return idxA < idxB ? -1 : 1;
}

function getOwningDoc(node: VirtualNode): VirtualDocument {
	if (node instanceof VirtualDocument) return node;
	return node.ownerDocument ?? new VirtualDocument();
}

function splitTextNode(text: VirtualText, offset: number): VirtualText {
	const doc = getOwningDoc(text);
	const tail = text.data.slice(offset);
	text.data = text.data.slice(0, offset);
	const newText = doc.createTextNode(tail);
	if (text.parentNode) {
		text.parentNode.insertBefore(newText, text.nextSibling);
	}
	return newText;
}

export class VirtualRange {
	static readonly START_TO_START = 0;
	static readonly START_TO_END = 1;
	static readonly END_TO_END = 2;
	static readonly END_TO_START = 3;

	readonly START_TO_START = 0;
	readonly START_TO_END = 1;
	readonly END_TO_END = 2;
	readonly END_TO_START = 3;

	private _startContainer: VirtualNode;
	private _startOffset: number;
	private _endContainer: VirtualNode;
	private _endOffset: number;

	constructor(doc?: VirtualDocument) {
		const initial = doc ?? new VirtualDocument();
		this._startContainer = initial;
		this._startOffset = 0;
		this._endContainer = initial;
		this._endOffset = 0;
	}

	get startContainer(): VirtualNode {
		return this._startContainer;
	}

	get startOffset(): number {
		return this._startOffset;
	}

	get endContainer(): VirtualNode {
		return this._endContainer;
	}

	get endOffset(): number {
		return this._endOffset;
	}

	get collapsed(): boolean {
		return (
			this._startContainer === this._endContainer &&
			this._startOffset === this._endOffset
		);
	}

	get commonAncestorContainer(): VirtualNode {
		const ancestorsA = new Set(getAncestors(this._startContainer));
		let cur: VirtualNode | null = this._endContainer;
		while (cur) {
			if (ancestorsA.has(cur)) return cur;
			cur = cur.parentNode;
		}
		return this._startContainer;
	}

	private _checkOffset(node: VirtualNode, offset: number): number {
		const n = offset >>> 0;
		const len = nodeLength(node);
		if (n > len) {
			throw new VirtualDOMException(
				`Offset ${n} is out of bounds for node length ${len}.`,
				'IndexSizeError',
			);
		}
		return n;
	}

	setStart(node: VirtualNode, offset: number): void {
		if (node.nodeType === 10) {
			throw new VirtualDOMException(
				'The given node is a DocumentType node.',
				'InvalidNodeTypeError',
			);
		}
		const off = this._checkOffset(node, offset);
		const sameRoot = getRoot(node) === getRoot(this._endContainer);
		this._startContainer = node;
		this._startOffset = off;
		if (
			!sameRoot ||
			comparePoints(node, off, this._endContainer, this._endOffset) > 0
		) {
			this._endContainer = node;
			this._endOffset = off;
		}
	}

	setEnd(node: VirtualNode, offset: number): void {
		if (node.nodeType === 10) {
			throw new VirtualDOMException(
				'The given node is a DocumentType node.',
				'InvalidNodeTypeError',
			);
		}
		const off = this._checkOffset(node, offset);
		const sameRoot = getRoot(node) === getRoot(this._startContainer);
		this._endContainer = node;
		this._endOffset = off;
		if (
			!sameRoot ||
			comparePoints(this._startContainer, this._startOffset, node, off) > 0
		) {
			this._startContainer = node;
			this._startOffset = off;
		}
	}

	setStartBefore(node: VirtualNode): void {
		if (!node.parentNode) {
			throw new VirtualDOMException(
				'The given Node has no parent.',
				'InvalidNodeTypeError',
			);
		}
		this.setStart(node.parentNode, childIndex(node));
	}

	setStartAfter(node: VirtualNode): void {
		if (!node.parentNode) {
			throw new VirtualDOMException(
				'The given Node has no parent.',
				'InvalidNodeTypeError',
			);
		}
		this.setStart(node.parentNode, childIndex(node) + 1);
	}

	setEndBefore(node: VirtualNode): void {
		if (!node.parentNode) {
			throw new VirtualDOMException(
				'The given Node has no parent.',
				'InvalidNodeTypeError',
			);
		}
		this.setEnd(node.parentNode, childIndex(node));
	}

	setEndAfter(node: VirtualNode): void {
		if (!node.parentNode) {
			throw new VirtualDOMException(
				'The given Node has no parent.',
				'InvalidNodeTypeError',
			);
		}
		this.setEnd(node.parentNode, childIndex(node) + 1);
	}

	collapse(toStart = false): void {
		if (toStart) {
			this._endContainer = this._startContainer;
			this._endOffset = this._startOffset;
		} else {
			this._startContainer = this._endContainer;
			this._startOffset = this._endOffset;
		}
	}

	selectNode(node: VirtualNode): void {
		if (!node.parentNode) {
			throw new VirtualDOMException(
				'The given Node has no parent.',
				'InvalidNodeTypeError',
			);
		}
		const idx = childIndex(node);
		this._startContainer = node.parentNode;
		this._startOffset = idx;
		this._endContainer = node.parentNode;
		this._endOffset = idx + 1;
	}

	selectNodeContents(node: VirtualNode): void {
		if (node.nodeType === 10) {
			throw new VirtualDOMException(
				'The given node is a DocumentType node.',
				'InvalidNodeTypeError',
			);
		}
		this._startContainer = node;
		this._startOffset = 0;
		this._endContainer = node;
		this._endOffset = nodeLength(node);
	}

	compareBoundaryPoints(how: number, sourceRange: VirtualRange): number {
		const rawHow = Number(how);
		const mode = Number.isFinite(rawHow) ? Math.trunc(rawHow) : NaN;
		if (
			mode !== VirtualRange.START_TO_START &&
			mode !== VirtualRange.START_TO_END &&
			mode !== VirtualRange.END_TO_END &&
			mode !== VirtualRange.END_TO_START
		) {
			throw new VirtualDOMException(
				`Invalid comparison constant ${rawHow}.`,
				'NotSupportedError',
			);
		}
		if (getRoot(this._startContainer) !== getRoot(sourceRange.startContainer)) {
			throw new VirtualDOMException(
				'The two ranges are not in the same tree.',
				'WrongDocumentError',
			);
		}

		let thisNode: VirtualNode;
		let thisOffset: number;
		let srcNode: VirtualNode;
		let srcOffset: number;

		switch (mode) {
			case VirtualRange.START_TO_START:
				thisNode = this._startContainer;
				thisOffset = this._startOffset;
				srcNode = sourceRange.startContainer;
				srcOffset = sourceRange.startOffset;
				break;
			case VirtualRange.START_TO_END:
				thisNode = this._endContainer;
				thisOffset = this._endOffset;
				srcNode = sourceRange.startContainer;
				srcOffset = sourceRange.startOffset;
				break;
			case VirtualRange.END_TO_END:
				thisNode = this._endContainer;
				thisOffset = this._endOffset;
				srcNode = sourceRange.endContainer;
				srcOffset = sourceRange.endOffset;
				break;
			default:
				thisNode = this._startContainer;
				thisOffset = this._startOffset;
				srcNode = sourceRange.endContainer;
				srcOffset = sourceRange.endOffset;
				break;
		}
		return comparePoints(thisNode, thisOffset, srcNode, srcOffset);
	}

	comparePoint(node: VirtualNode, offset: number): number {
		if (getRoot(node) !== getRoot(this._startContainer)) {
			throw new VirtualDOMException(
				'The given node is not in the same tree as this range.',
				'WrongDocumentError',
			);
		}
		if (node.nodeType === 10) {
			throw new VirtualDOMException(
				'The given node is a DocumentType node.',
				'InvalidNodeTypeError',
			);
		}
		const off = this._checkOffset(node, offset);
		if (comparePoints(node, off, this._startContainer, this._startOffset) < 0) {
			return -1;
		}
		if (comparePoints(node, off, this._endContainer, this._endOffset) > 0) {
			return 1;
		}
		return 0;
	}

	isPointInRange(node: VirtualNode, offset: number): boolean {
		if (getRoot(node) !== getRoot(this._startContainer)) {
			return false;
		}
		if (node.nodeType === 10) {
			throw new VirtualDOMException(
				'The given node is a DocumentType node.',
				'InvalidNodeTypeError',
			);
		}
		const off = this._checkOffset(node, offset);
		return (
			comparePoints(node, off, this._startContainer, this._startOffset) >= 0 &&
			comparePoints(node, off, this._endContainer, this._endOffset) <= 0
		);
	}

	intersectsNode(node: VirtualNode): boolean {
		if (getRoot(node) !== getRoot(this._startContainer)) {
			return false;
		}
		const parent = node.parentNode;
		if (!parent) return true;
		const idx = childIndex(node);
		const afterStart =
			comparePoints(parent, idx + 1, this._startContainer, this._startOffset) >
			0;
		const beforeEnd =
			comparePoints(parent, idx, this._endContainer, this._endOffset) < 0;
		return afterStart && beforeEnd;
	}

	deleteContents(): void {
		if (this.collapsed) return;

		const startNode = this._startContainer;
		const startOffset = this._startOffset;
		const endNode = this._endContainer;
		const endOffset = this._endOffset;

		if (
			startNode === endNode &&
			(startNode instanceof VirtualText || startNode instanceof VirtualComment)
		) {
			startNode.data =
				startNode.data.slice(0, startOffset) + startNode.data.slice(endOffset);
			this._endOffset = startOffset;
			return;
		}

		if (startNode === endNode) {
			const toRemove = startNode.childNodes.slice(startOffset, endOffset);
			for (const child of toRemove) {
				startNode.removeChild(child);
			}
			this._endOffset = startOffset;
			return;
		}

		// Cross-node deletion: extract and discard.
		this.extractContents();
	}

	extractContents(): VirtualDocumentFragment {
		const doc = getOwningDoc(this._startContainer);
		const fragment = doc.createDocumentFragment();
		if (this.collapsed) return fragment;

		const startNode = this._startContainer;
		const startOffset = this._startOffset;
		const endNode = this._endContainer;
		const endOffset = this._endOffset;

		if (
			startNode === endNode &&
			(startNode instanceof VirtualText || startNode instanceof VirtualComment)
		) {
			const slice = startNode.data.slice(startOffset, endOffset);
			const cloned =
				startNode instanceof VirtualText
					? doc.createTextNode(slice)
					: doc.createComment(slice);
			fragment.appendChild(cloned);
			startNode.data =
				startNode.data.slice(0, startOffset) + startNode.data.slice(endOffset);
			this._endOffset = startOffset;
			return fragment;
		}

		if (startNode === endNode) {
			const moving = startNode.childNodes.slice(startOffset, endOffset);
			for (const child of moving) {
				fragment.appendChild(child);
			}
			this._endOffset = startOffset;
			return fragment;
		}

		const common = this.commonAncestorContainer;

		// Determine new collapse position in common ancestor.
		let newNode: VirtualNode;
		let newOffset: number;
		if (startNode.contains(endNode)) {
			newNode = startNode;
			newOffset = startOffset;
		} else {
			let ref = startNode;
			while (ref.parentNode && ref.parentNode !== common) {
				ref = ref.parentNode;
			}
			newNode = ref.parentNode ?? common;
			newOffset = childIndex(ref) + 1;
		}

		let startDirectChild: VirtualNode | null = null;
		if (startNode !== common) {
			let cur: VirtualNode = startNode;
			while (cur.parentNode && cur.parentNode !== common) {
				cur = cur.parentNode;
			}
			if (cur.parentNode === common) startDirectChild = cur;
		}
		let endDirectChild: VirtualNode | null = null;
		if (endNode !== common) {
			let cur: VirtualNode = endNode;
			while (cur.parentNode && cur.parentNode !== common) {
				cur = cur.parentNode;
			}
			if (cur.parentNode === common) endDirectChild = cur;
		}
		const firstPartiallyContained: VirtualNode | null = startDirectChild;
		const lastPartiallyContained: VirtualNode | null = endDirectChild;
		const firstIdx = startDirectChild
			? childIndex(startDirectChild) + 1
			: startOffset;
		const lastIdx = endDirectChild ? childIndex(endDirectChild) : endOffset;
		const containedChildren: VirtualNode[] = [];
		const commonChildren = common.childNodes;
		for (let i = firstIdx; i < lastIdx; i++) {
			containedChildren.push(commonChildren[i]);
		}

		if (firstPartiallyContained) {
			if (
				firstPartiallyContained instanceof VirtualText ||
				firstPartiallyContained instanceof VirtualComment
			) {
				const slice = firstPartiallyContained.data.slice(startOffset);
				fragment.appendChild(
					firstPartiallyContained instanceof VirtualText
						? doc.createTextNode(slice)
						: doc.createComment(slice),
				);
				firstPartiallyContained.data = firstPartiallyContained.data.slice(
					0,
					startOffset,
				);
			} else {
				const clone = firstPartiallyContained.cloneNode(false);
				const subRange = new VirtualRange(doc);
				subRange.setStart(startNode, startOffset);
				subRange.setEnd(
					firstPartiallyContained,
					nodeLength(firstPartiallyContained),
				);
				clone.appendChild(subRange.extractContents());
				fragment.appendChild(clone);
			}
		}

		for (const child of containedChildren) {
			fragment.appendChild(child);
		}

		if (lastPartiallyContained) {
			if (
				lastPartiallyContained instanceof VirtualText ||
				lastPartiallyContained instanceof VirtualComment
			) {
				const slice = lastPartiallyContained.data.slice(0, endOffset);
				fragment.appendChild(
					lastPartiallyContained instanceof VirtualText
						? doc.createTextNode(slice)
						: doc.createComment(slice),
				);
				lastPartiallyContained.data =
					lastPartiallyContained.data.slice(endOffset);
			} else {
				const clone = lastPartiallyContained.cloneNode(false);
				const subRange = new VirtualRange(doc);
				subRange.setStart(lastPartiallyContained, 0);
				subRange.setEnd(endNode, endOffset);
				clone.appendChild(subRange.extractContents());
				fragment.appendChild(clone);
			}
		}

		this._startContainer = newNode;
		this._startOffset = Math.min(newOffset, nodeLength(newNode));
		this._endContainer = this._startContainer;
		this._endOffset = this._startOffset;
		return fragment;
	}

	cloneContents(): VirtualDocumentFragment {
		const doc = getOwningDoc(this._startContainer);
		const fragment = doc.createDocumentFragment();
		if (this.collapsed) return fragment;

		const startNode = this._startContainer;
		const startOffset = this._startOffset;
		const endNode = this._endContainer;
		const endOffset = this._endOffset;

		if (
			startNode === endNode &&
			(startNode instanceof VirtualText || startNode instanceof VirtualComment)
		) {
			const slice = startNode.data.slice(startOffset, endOffset);
			fragment.appendChild(
				startNode instanceof VirtualText
					? doc.createTextNode(slice)
					: doc.createComment(slice),
			);
			return fragment;
		}

		if (startNode === endNode) {
			for (let i = startOffset; i < endOffset; i++) {
				fragment.appendChild(startNode.childNodes[i].cloneNode(true));
			}
			return fragment;
		}

		const common = this.commonAncestorContainer;
		let startDirectChild: VirtualNode | null = null;
		if (startNode !== common) {
			let cur: VirtualNode = startNode;
			while (cur.parentNode && cur.parentNode !== common) {
				cur = cur.parentNode;
			}
			if (cur.parentNode === common) startDirectChild = cur;
		}
		let endDirectChild: VirtualNode | null = null;
		if (endNode !== common) {
			let cur: VirtualNode = endNode;
			while (cur.parentNode && cur.parentNode !== common) {
				cur = cur.parentNode;
			}
			if (cur.parentNode === common) endDirectChild = cur;
		}
		const firstPartiallyContained: VirtualNode | null = startDirectChild;
		const lastPartiallyContained: VirtualNode | null = endDirectChild;
		const firstIdx = startDirectChild
			? childIndex(startDirectChild) + 1
			: startOffset;
		const lastIdx = endDirectChild ? childIndex(endDirectChild) : endOffset;
		const containedChildren: VirtualNode[] = [];
		const commonChildren = common.childNodes;
		for (let i = firstIdx; i < lastIdx; i++) {
			containedChildren.push(commonChildren[i]);
		}

		if (firstPartiallyContained) {
			if (
				firstPartiallyContained instanceof VirtualText ||
				firstPartiallyContained instanceof VirtualComment
			) {
				const slice = firstPartiallyContained.data.slice(startOffset);
				fragment.appendChild(
					firstPartiallyContained instanceof VirtualText
						? doc.createTextNode(slice)
						: doc.createComment(slice),
				);
			} else {
				const clone = firstPartiallyContained.cloneNode(false);
				const subRange = new VirtualRange(doc);
				subRange.setStart(startNode, startOffset);
				subRange.setEnd(
					firstPartiallyContained,
					nodeLength(firstPartiallyContained),
				);
				clone.appendChild(subRange.cloneContents());
				fragment.appendChild(clone);
			}
		}

		for (const child of containedChildren) {
			fragment.appendChild(child.cloneNode(true));
		}

		if (lastPartiallyContained) {
			if (
				lastPartiallyContained instanceof VirtualText ||
				lastPartiallyContained instanceof VirtualComment
			) {
				const slice = lastPartiallyContained.data.slice(0, endOffset);
				fragment.appendChild(
					lastPartiallyContained instanceof VirtualText
						? doc.createTextNode(slice)
						: doc.createComment(slice),
				);
			} else {
				const clone = lastPartiallyContained.cloneNode(false);
				const subRange = new VirtualRange(doc);
				subRange.setStart(lastPartiallyContained, 0);
				subRange.setEnd(endNode, endOffset);
				clone.appendChild(subRange.cloneContents());
				fragment.appendChild(clone);
			}
		}

		return fragment;
	}

	insertNode(node: VirtualNode): void {
		if (
			this._startContainer instanceof VirtualComment ||
			(this._startContainer instanceof VirtualText &&
				!this._startContainer.parentNode)
		) {
			throw new VirtualDOMException(
				'Cannot insert a node at this range start container.',
				'HierarchyRequestError',
			);
		}
		if (node === this._startContainer || node.contains(this._startContainer)) {
			throw new VirtualDOMException(
				'Cannot insert an ancestor of the range start container.',
				'HierarchyRequestError',
			);
		}

		const wasCollapsed = this.collapsed;
		let parent: VirtualNode;
		let refNode: VirtualNode | null;

		if (this._startContainer instanceof VirtualText) {
			const textNode = this._startContainer;
			parent = textNode.parentNode!;
			const newText = splitTextNode(textNode, this._startOffset);
			refNode = newText;
			if (this._endContainer === textNode) {
				this._endContainer = newText;
				this._endOffset = Math.max(0, this._endOffset - this._startOffset);
			}
		} else {
			parent = this._startContainer;
			refNode = parent.childNodes[this._startOffset] ?? null;
		}

		const insertedCount =
			node instanceof VirtualDocumentFragment ? node.childNodes.length : 1;
		parent.insertBefore(node, refNode);

		if (wasCollapsed) {
			const endIdx = refNode ? childIndex(refNode) : parent.childNodes.length;
			this._startContainer = parent;
			this._startOffset = Math.max(0, endIdx - insertedCount);
			this._endContainer = parent;
			this._endOffset = endIdx;
		}
	}

	surroundContents(newParent: VirtualNode): void {
		if (
			newParent instanceof VirtualDocument ||
			newParent instanceof VirtualDocumentFragment ||
			newParent instanceof VirtualText ||
			newParent instanceof VirtualComment
		) {
			throw new VirtualDOMException(
				'newParent cannot be a Document, DocumentFragment, Text, or Comment node.',
				'InvalidNodeTypeError',
			);
		}

		// Per spec, throw InvalidStateError if any non-Text node is partially selected.
		const common = this.commonAncestorContainer;
		if (this._startContainer !== this._endContainer) {
			let cur: VirtualNode | null = this._startContainer;
			while (cur && cur !== common) {
				if (!(cur instanceof VirtualText)) {
					throw new VirtualDOMException(
						'The Range has partially selected a non-Text node.',
						'InvalidStateError',
					);
				}
				cur = cur.parentNode;
			}
			cur = this._endContainer;
			while (cur && cur !== common) {
				if (!(cur instanceof VirtualText)) {
					throw new VirtualDOMException(
						'The Range has partially selected a non-Text node.',
						'InvalidStateError',
					);
				}
				cur = cur.parentNode;
			}
		}

		if (
			newParent === this._startContainer ||
			newParent.contains(this._startContainer)
		) {
			throw new VirtualDOMException(
				'Cannot surround range contents with an ancestor of the range start container.',
				'HierarchyRequestError',
			);
		}

		const extracted = this.extractContents();
		while (newParent.childNodes.length > 0) {
			newParent.removeChild(newParent.childNodes[0]);
		}
		this.insertNode(newParent);
		newParent.appendChild(extracted);
		this.selectNode(newParent);
	}

	createContextualFragment(html: string): VirtualDocumentFragment {
		const doc = getOwningDoc(this._startContainer);
		const ctxEl =
			this._startContainer instanceof VirtualElement
				? this._startContainer
				: this._startContainer.parentNode instanceof VirtualElement
					? this._startContainer.parentNode
					: null;
		const ctxNs = ctxEl
			? ctxEl.localName.length === 13 &&
				(ctxEl.localName === 'foreignobject' ||
					ctxEl.localName.toLowerCase() === 'foreignobject')
				? 'http://www.w3.org/1999/xhtml'
				: ctxEl.namespaceURI
			: null;
		return parseHTMLFragment(String(html), doc, ctxNs);
	}

	cloneRange(): VirtualRange {
		const clone = new VirtualRange(getOwningDoc(this._startContainer));
		clone._startContainer = this._startContainer;
		clone._startOffset = this._startOffset;
		clone._endContainer = this._endContainer;
		clone._endOffset = this._endOffset;
		return clone;
	}

	detach(): void {
		// Per WHATWG DOM standard, detach() is a no-op kept for compatibility.
	}

	toString(): string {
		if (this.collapsed) return '';
		const startNode = this._startContainer;
		const startOffset = this._startOffset;
		const endNode = this._endContainer;
		const endOffset = this._endOffset;

		if (startNode === endNode && startNode instanceof VirtualText) {
			return startNode.data.slice(startOffset, endOffset);
		}

		let result = '';
		let started = false;
		let done = false;
		const common = this.commonAncestorContainer;

		const walk = (node: VirtualNode): void => {
			if (done) return;
			if (node === startNode && node === endNode) {
				started = true;
				const children = node.childNodes;
				for (let i = startOffset; i < endOffset && !done; i++) {
					walk(children[i]);
				}
				done = true;
				return;
			}
			if (node === startNode) {
				started = true;
				if (node instanceof VirtualText) {
					result += node.data.slice(startOffset);
					return;
				}
				const children = node.childNodes;
				for (let i = startOffset; i < children.length && !done; i++) {
					walk(children[i]);
				}
				return;
			}
			if (node === endNode) {
				if (node instanceof VirtualText) {
					result += node.data.slice(0, endOffset);
					done = true;
					return;
				}
				const children = node.childNodes;
				for (let i = 0; i < endOffset && !done; i++) {
					walk(children[i]);
				}
				done = true;
				return;
			}
			if (node instanceof VirtualText) {
				if (started) result += node.data;
				return;
			}
			const children = node.childNodes;
			for (let i = 0; i < children.length && !done; i++) {
				walk(children[i]);
			}
		};

		walk(common);
		return result;
	}

	getClientRects(): VirtualDOMRect[] {
		const rects: VirtualDOMRect[] = [];
		const seen = new Set<VirtualElement>();

		const collect = (node: VirtualNode): void => {
			if (node instanceof VirtualElement && this.intersectsNode(node)) {
				if (!seen.has(node)) {
					seen.add(node);
					const r = node.getBoundingClientRect();
					if (r.width > 0 || r.height > 0 || r.x !== 0 || r.y !== 0) {
						rects.push(new VirtualDOMRect(r.x, r.y, r.width, r.height));
					}
				}
			}
			for (const child of node.childNodes) {
				collect(child);
			}
		};

		collect(this.commonAncestorContainer);
		if (rects.length === 0) {
			const fallbackEl =
				this._startContainer instanceof VirtualElement
					? this._startContainer
					: this._startContainer.parentElement;
			if (fallbackEl) {
				const r = fallbackEl.getBoundingClientRect();
				rects.push(new VirtualDOMRect(r.x, r.y, r.width, r.height));
			}
		}
		return rects;
	}

	getBoundingClientRect(): VirtualDOMRect {
		const rects = this.getClientRects();
		if (rects.length === 0) {
			return new VirtualDOMRect(0, 0, 0, 0);
		}
		let minLeft = Infinity;
		let minTop = Infinity;
		let maxRight = -Infinity;
		let maxBottom = -Infinity;
		for (const r of rects) {
			if (r.left < minLeft) minLeft = r.left;
			if (r.top < minTop) minTop = r.top;
			if (r.right > maxRight) maxRight = r.right;
			if (r.bottom > maxBottom) maxBottom = r.bottom;
		}
		return new VirtualDOMRect(
			minLeft,
			minTop,
			maxRight - minLeft,
			maxBottom - minTop,
		);
	}
}

// ---------------------------------------------------------------------------
// VirtualDOMParser & VirtualXMLSerializer
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string | null {
	let amp = text.indexOf('&');
	if (amp === -1) return text;
	let out = '';
	let pos = 0;
	while (amp !== -1) {
		const semi = text.indexOf(';', amp + 1);
		if (semi === -1) return null;
		const inner = text.slice(amp + 1, semi);
		let rep: string | null = null;
		if (inner.length >= 2) {
			const c0 = inner.charCodeAt(0);
			if (c0 === 35) {
				const c1 = inner.charCodeAt(1);
				if (c1 === 120 && inner.length >= 3) {
					let valid = true;
					let cp = 0;
					for (let j = 2; j < inner.length; j++) {
						const d = inner.charCodeAt(j);
						const v =
							d >= 48 && d <= 57
								? d - 48
								: d >= 97 && d <= 102
									? d - 87
									: d >= 65 && d <= 70
										? d - 55
										: -1;
						if (v < 0) {
							valid = false;
							break;
						}
						cp = cp * 16 + v;
						if (cp > 0x10ffff) {
							valid = false;
							break;
						}
					}
					if (valid && cp > 0) rep = String.fromCodePoint(cp);
				} else if (c1 >= 48 && c1 <= 57) {
					let valid = true;
					let cp = c1 - 48;
					for (let j = 2; j < inner.length; j++) {
						const d = inner.charCodeAt(j);
						if (d < 48 || d > 57) {
							valid = false;
							break;
						}
						cp = cp * 10 + (d - 48);
						if (cp > 0x10ffff) {
							valid = false;
							break;
						}
					}
					if (valid && cp > 0) rep = String.fromCodePoint(cp);
				}
			} else {
				switch (inner) {
					case 'amp':
						rep = '&';
						break;
					case 'lt':
						rep = '<';
						break;
					case 'gt':
						rep = '>';
						break;
					case 'quot':
						rep = '"';
						break;
					case 'apos':
						rep = "'";
						break;
				}
			}
		}
		if (rep === null) {
			return null;
		}
		out += text.slice(pos, amp) + rep;
		pos = semi + 1;
		amp = text.indexOf('&', pos);
	}
	return pos === 0 ? text : out + text.slice(pos);
}

function escapeXmlText(text: string): string {
	const len = text.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c === 38 || c === 60 || c === 62) {
			if (i > start) out += text.slice(start, i);
			out += c === 38 ? '&amp;' : c === 60 ? '&lt;' : '&gt;';
			start = i + 1;
		}
	}
	return start === 0 ? text : start < len ? out + text.slice(start) : out;
}

function escapeXmlAttr(value: string): string {
	const len = value.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c === 38 || c === 34 || c === 60 || c === 62) {
			if (i > start) out += value.slice(start, i);
			out +=
				c === 38 ? '&amp;' : c === 34 ? '&quot;' : c === 60 ? '&lt;' : '&gt;';
			start = i + 1;
		}
	}
	return start === 0 ? value : start < len ? out + value.slice(start) : out;
}

function createParserErrorDocument(message: string): VirtualDocument {
	const doc = new VirtualDocument();
	const err = doc.createElement('parsererror');
	err.appendChild(doc.createTextNode(message));
	doc.appendChild(err);
	return doc;
}

const XML_WS_RE = /\s/;

function isXmlTagNameChar(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 46 ||
		c === 58 ||
		c === 45
	);
}

function isXmlWs(xml: string, p: number): boolean {
	const c = xml.charCodeAt(p);
	if (c === 32 || (c >= 9 && c <= 13)) return true;
	// Fall back to regex so non-ASCII JS whitespace keeps exact parity.
	return c > 127 ? XML_WS_RE.test(xml[p]) : false;
}

function parseXMLDocument(
	xml: string,
	mime: DOMParserSupportedType = 'application/xml',
): VirtualDocument {
	const defaultNs =
		mime === 'image/svg+xml'
			? 'http://www.w3.org/2000/svg'
			: mime === 'application/xhtml+xml'
				? 'http://www.w3.org/1999/xhtml'
				: null;
	const doc = new VirtualDocument();
	doc._isXML = true;
	const stack: VirtualNode[] = [doc];
	const nsStack: Array<{
		defaultNs: string | null;
		prefixes: Map<string, string> | null;
	}> = [{ defaultNs, prefixes: null }];
	const len = xml.length;
	let pos = 0;
	let rootCount = 0;
	let rootEl: VirtualElement | null = null;
	let docPisBefore: VirtualNode[] | null = null;
	let docPisAfter: VirtualNode[] | null = null;
	const prevSkipDetached = doc._skipDetachedRegister;
	doc._skipDetachedRegister = true;
	try {
		while (pos < len) {
			const lt = xml.indexOf('<', pos);
			if (lt < 0) {
				const text = decodeXmlEntities(xml.slice(pos));
				if (text === null) {
					return createParserErrorDocument(
						'XML parsing error: undefined or invalid entity reference',
					);
				}
				if (text) {
					if (stack.length === 1) {
						let blank = true;
						for (let k = 0; k < text.length; k++) {
							const c = text.charCodeAt(k);
							if (
								c === 32 ||
								c === 9 ||
								c === 10 ||
								c === 13 ||
								c === 12 ||
								c === 11
							) {
								continue;
							}
							blank = c >= 128 ? text.trim().length === 0 : false;
							break;
						}
						if (!blank) {
							return createParserErrorDocument(
								'XML parsing error: unexpected text outside root element',
							);
						}
					} else {
						stack[stack.length - 1]._appendParsedChild(
							doc.createTextNode(text),
							doc,
						);
					}
				}
				break;
			}

			if (lt > pos) {
				const text = decodeXmlEntities(xml.slice(pos, lt));
				if (text === null) {
					return createParserErrorDocument(
						'XML parsing error: undefined or invalid entity reference',
					);
				}
				if (text) {
					if (stack.length === 1) {
						let blank = true;
						for (let k = 0; k < text.length; k++) {
							const c = text.charCodeAt(k);
							if (
								c === 32 ||
								c === 9 ||
								c === 10 ||
								c === 13 ||
								c === 12 ||
								c === 11
							) {
								continue;
							}
							blank = c >= 128 ? text.trim().length === 0 : false;
							break;
						}
						if (!blank) {
							return createParserErrorDocument(
								'XML parsing error: unexpected text outside root element',
							);
						}
					} else {
						stack[stack.length - 1]._appendParsedChild(
							doc.createTextNode(text),
							doc,
						);
					}
				}
				pos = lt;
			}

			// CDATA section: <![CDATA[ ... ]]>
			if (xml.startsWith('<![CDATA[', pos)) {
				const end = xml.indexOf(']]>', pos + 9);
				if (end < 0) {
					return createParserErrorDocument(
						'XML parsing error: unterminated CDATA section',
					);
				}
				if (stack.length > 1) {
					stack[stack.length - 1]._appendParsedChild(
						doc.createCDATASection(xml.slice(pos + 9, end)),
						doc,
					);
				}
				pos = end + 3;
				continue;
			}

			// Comment: <!-- ... -->
			if (xml.startsWith('<!--', pos)) {
				const end = xml.indexOf('-->', pos + 4);
				if (end < 0) {
					return createParserErrorDocument(
						'XML parsing error: unterminated comment',
					);
				}
				const commentBody = xml.slice(pos + 4, end);
				// XML 1.0 section 2.5 forbids '--' inside comments and trailing '-' before '-->'.
				if (commentBody.includes('--') || commentBody.endsWith('-')) {
					return createParserErrorDocument(
						'XML parsing error: invalid comment syntax',
					);
				}
				if (stack.length > 1) {
					stack[stack.length - 1]._appendParsedChild(
						doc.createComment(commentBody),
						doc,
					);
				}
				pos = end + 3;
				continue;
			}

			// Processing instruction: <?target data?>
			if (xml.startsWith('<?', pos)) {
				const end = xml.indexOf('?>', pos + 2);
				if (end < 0) {
					return createParserErrorDocument(
						'XML parsing error: unterminated processing instruction',
					);
				}
				const raw = xml.slice(pos + 2, end);
				let targetEnd = 0;
				while (targetEnd < raw.length && !isXmlWs(raw, targetEnd)) {
					targetEnd++;
				}
				const target = raw.slice(0, targetEnd);
				if (target && !(pos === 0 && target === 'xml')) {
					let dataStart = targetEnd;
					while (dataStart < raw.length && isXmlWs(raw, dataStart)) {
						dataStart++;
					}
					const data = raw.slice(dataStart);
					const pi = new VirtualProcessingInstruction(
						doc,
						doc.createDocumentFragment().nodeId,
						target,
						data,
					);
					if (stack.length === 1) {
						if (rootEl === null) {
							(docPisBefore ??= []).push(pi);
						} else {
							(docPisAfter ??= []).push(pi);
						}
					} else {
						stack[stack.length - 1]._appendParsedChild(pi, doc);
					}
				}
				pos = end + 2;
				continue;
			}

			// DOCTYPE: <! ... >
			if (xml.startsWith('<!', pos)) {
				const end = xml.indexOf('>', pos + 2);
				if (end < 0) {
					return createParserErrorDocument(
						'XML parsing error: unterminated declaration',
					);
				}
				pos = end + 1;
				continue;
			}

			// Closing tag: </name>
			if (xml[pos + 1] === '/') {
				const gt = xml.indexOf('>', pos + 2);
				if (gt < 0) {
					return createParserErrorDocument(
						'XML parsing error: unterminated closing tag',
					);
				}
				const closeName = xml.slice(pos + 2, gt).trim();
				const top = stack[stack.length - 1];
				if (
					!(top instanceof VirtualElement) ||
					(top.tagName !== closeName &&
						top.localName !== closeName.toLowerCase())
				) {
					return createParserErrorDocument(
						`XML parsing error: mismatched closing tag </${closeName}>`,
					);
				}
				stack.pop();
				nsStack.pop();
				pos = gt + 1;
				continue;
			}

			// Opening tag: <name attr="val" ... /?>
			let p = pos + 1;
			while (p < len && isXmlTagNameChar(xml.charCodeAt(p))) {
				p++;
			}
			if (p === pos + 1) {
				return createParserErrorDocument(
					'XML parsing error: invalid opening tag',
				);
			}
			const tagName = xml.slice(pos + 1, p);
			const seenAttrs = new Set<string>();
			const pendingAttrs: Array<[string, string]> = [];
			let selfClosing = false;
			let closed = false;

			while (p < len) {
				while (p < len && isXmlWs(xml, p)) p++;
				if (p >= len) break;
				const ch = xml.charCodeAt(p);
				if (ch === 62) {
					p++;
					closed = true;
					break;
				}
				if (ch === 47 && xml.charCodeAt(p + 1) === 62) {
					selfClosing = true;
					closed = true;
					p += 2;
					break;
				}
				const nameStart = p;
				while (p < len) {
					const c = xml.charCodeAt(p);
					if (
						c === 61 ||
						c === 47 ||
						c === 62 ||
						c === 32 ||
						(c >= 9 && c <= 13)
					)
						break;
					if (c > 127 && XML_WS_RE.test(xml[p])) break;
					p++;
				}
				const attrName = xml.slice(nameStart, p);
				if (!attrName) {
					return createParserErrorDocument(
						'XML parsing error: invalid attribute name',
					);
				}
				while (p < len && isXmlWs(xml, p)) p++;
				if (xml.charCodeAt(p) !== 61) {
					return createParserErrorDocument(
						`XML parsing error: expected '=' after attribute '${attrName}'`,
					);
				}
				p++;
				while (p < len && isXmlWs(xml, p)) p++;
				const quote = xml[p];
				if (quote !== '"' && quote !== "'") {
					return createParserErrorDocument(
						`XML parsing error: expected quote for attribute '${attrName}'`,
					);
				}
				p++;
				const valStart = p;
				const endQ = xml.indexOf(quote, p);
				if (endQ < 0) {
					return createParserErrorDocument(
						`XML parsing error: unterminated attribute '${attrName}'`,
					);
				}
				if (seenAttrs.has(attrName)) {
					return createParserErrorDocument(
						`XML parsing error: duplicate attribute '${attrName}'`,
					);
				}
				seenAttrs.add(attrName);
				const rawAttrVal = xml.slice(valStart, endQ);
				if (rawAttrVal.includes('<')) {
					return createParserErrorDocument(
						`XML parsing error: unescaped '<' in attribute '${attrName}'`,
					);
				}
				const attrVal = decodeXmlEntities(rawAttrVal);
				if (attrVal === null) {
					return createParserErrorDocument(
						'XML parsing error: undefined or invalid entity reference',
					);
				}
				pendingAttrs.push([attrName, attrVal]);
				p = endQ + 1;
			}

			if (!closed) {
				return createParserErrorDocument(
					`XML parsing error: unterminated tag <${tagName}>`,
				);
			}

			const parentScope = nsStack[nsStack.length - 1];
			let scope = parentScope;
			let clonedScope = false;
			for (let i = 0; i < pendingAttrs.length; i++) {
				const entry = pendingAttrs[i];
				const attrName = entry[0];
				const attrVal = entry[1];
				if (attrName === 'xmlns') {
					if (!clonedScope) {
						scope = {
							defaultNs: parentScope.defaultNs,
							prefixes: parentScope.prefixes
								? new Map(parentScope.prefixes)
								: null,
						};
						clonedScope = true;
					}
					scope.defaultNs = attrVal === '' ? null : attrVal;
				} else if (attrName.startsWith('xmlns:')) {
					const pfx = attrName.slice(6);
					if (!pfx) {
						return createParserErrorDocument(
							'XML parsing error: invalid namespace declaration',
						);
					}
					if (!clonedScope) {
						scope = {
							defaultNs: parentScope.defaultNs,
							prefixes: parentScope.prefixes
								? new Map(parentScope.prefixes)
								: new Map(),
						};
						clonedScope = true;
					} else if (!scope.prefixes) {
						scope.prefixes = new Map();
					}
					const prefixes = scope.prefixes ?? (scope.prefixes = new Map());
					if (attrVal === '') {
						prefixes.delete(pfx);
					} else {
						prefixes.set(pfx, attrVal);
					}
				}
			}

			let elNs: string | null = scope.defaultNs;
			const tagColon = tagName.indexOf(':');
			if (tagColon > 0) {
				const pfx = tagName.slice(0, tagColon);
				if (pfx === 'xml') {
					elNs = 'http://www.w3.org/XML/1998/namespace';
				} else if (pfx === 'xmlns') {
					elNs = 'http://www.w3.org/2000/xmlns/';
				} else {
					const bound = scope.prefixes?.get(pfx);
					if (!bound) {
						return createParserErrorDocument(
							`XML parsing error: unbound namespace prefix '${pfx}' on <${tagName}>`,
						);
					}
					elNs = bound;
				}
			}

			let el: VirtualElement;
			try {
				el = doc.createElementNS(elNs, tagName);
			} catch {
				return createParserErrorDocument(
					`XML parsing error: invalid tag name <${tagName}>`,
				);
			}

			for (let i = 0; i < pendingAttrs.length; i++) {
				const entry = pendingAttrs[i];
				const attrName = entry[0];
				const attrVal = entry[1];
				if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
					el.setAttribute(attrName, attrVal);
					continue;
				}
				const attrColon = attrName.indexOf(':');
				if (attrColon > 0) {
					const pfx = attrName.slice(0, attrColon);
					let attrNs: string | undefined;
					if (pfx === 'xml') {
						attrNs = 'http://www.w3.org/XML/1998/namespace';
					} else {
						attrNs = scope.prefixes?.get(pfx);
					}
					if (!attrNs) {
						return createParserErrorDocument(
							`XML parsing error: unbound namespace prefix '${pfx}' on attribute '${attrName}'`,
						);
					}
					el.setAttributeNS(attrNs, attrName, attrVal);
				} else {
					el.setAttribute(attrName, attrVal);
				}
			}

			if (stack.length === 1) {
				rootCount++;
				if (rootCount > 1) {
					return createParserErrorDocument(
						'XML parsing error: multiple root elements',
					);
				}
				rootEl = el;
			} else {
				stack[stack.length - 1]._appendParsedChild(el, doc);
			}
			if (!selfClosing) {
				stack.push(el);
				nsStack.push(scope);
			}
			pos = p;
		}
	} finally {
		doc._skipDetachedRegister = prevSkipDetached;
	}

	if (stack.length !== 1 || rootCount === 0 || !rootEl) {
		return createParserErrorDocument(
			'XML parsing error: unclosed element or empty document',
		);
	}
	if (docPisBefore) {
		for (const pi of docPisBefore) doc.appendChild(pi);
	}
	doc.appendChild(rootEl);
	if (docPisAfter) {
		for (const pi of docPisAfter) doc.appendChild(pi);
	}
	return doc;
}

export type DOMParserSupportedType =
	| 'text/html'
	| 'text/xml'
	| 'application/xml'
	| 'application/xhtml+xml'
	| 'image/svg+xml';

const STANDARDS_DOCTYPE_RE = /^<!doctype\s+html(?:\s|>)/i;

function hasStandardsDoctype(html: string): boolean {
	let i = 0;
	const len = html.length;
	while (i < len) {
		const ch = html.charCodeAt(i);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
			i++;
			continue;
		}
		if (html.startsWith('<!--', i)) {
			const end = html.indexOf('-->', i + 4);
			if (end < 0) return false;
			i = end + 3;
			continue;
		}
		break;
	}
	if (
		i + 15 > html.length ||
		html.charCodeAt(i) !== 60 ||
		html.charCodeAt(i + 1) !== 33
	) {
		return false;
	}
	return STANDARDS_DOCTYPE_RE.test(html.slice(i, i + 20));
}

export class VirtualDOMParser {
	parseFromString(str: string, type: DOMParserSupportedType): VirtualDocument {
		const input = String(str);
		const mime = String(type);
		switch (mime) {
			case 'text/html': {
				const doc = parseHTMLDocument(input);
				(doc as { compatMode: 'CSS1Compat' | 'BackCompat' }).compatMode =
					hasStandardsDoctype(input) ? 'CSS1Compat' : 'BackCompat';
				return doc;
			}
			case 'text/xml':
			case 'application/xml':
			case 'application/xhtml+xml':
			case 'image/svg+xml':
				return parseXMLDocument(input, mime);
			default:
				throw new TypeError(
					`Failed to execute 'parseFromString' on 'DOMParser': unsupported MIME type '${mime}'`,
				);
		}
	}
}

export class VirtualXMLSerializer {
	serializeToString(root: VirtualNode): string {
		return this.serializeNode(root, null);
	}

	private serializeNode(
		root: VirtualNode,
		nsMap: Map<string, string> | null,
	): string {
		if (root.nodeType === 7) {
			const pi = root as unknown as { target: string; data: string };
			return pi.data ? `<?${pi.target} ${pi.data}?>` : `<?${pi.target}?>`;
		}
		if (root.nodeType === 4) {
			return `<![CDATA[${(root as unknown as { data: string }).data}]]>`;
		}
		if (root instanceof VirtualText) {
			return escapeXmlText(root.data);
		}
		if (root instanceof VirtualComment) {
			return `<!--${root.data}-->`;
		}
		if (root instanceof VirtualElement) {
			const name =
				root.namespaceURI === 'http://www.w3.org/1999/xhtml'
					? root.localName
					: root.tagName;
			let out = `<${name}`;
			let nextNs = nsMap;
			let cloned = false;
			for (const [k, v] of root._attrMap) {
				out += ` ${k}="${escapeXmlAttr(v)}"`;
				if (k === 'xmlns') {
					if (!cloned) {
						nextNs = nsMap ? new Map(nsMap) : new Map();
						cloned = true;
					}
					nextNs!.set('', v);
				} else if (k.startsWith('xmlns:') && k.length > 6) {
					if (!cloned) {
						nextNs = nsMap ? new Map(nsMap) : new Map();
						cloned = true;
					}
					nextNs!.set(k.slice(6), v);
				}
			}
			const ns = root.namespaceURI;
			const colon = name.indexOf(':');
			if (ns) {
				if (colon > 0) {
					const prefix = name.slice(0, colon);
					if (
						prefix !== 'xml' &&
						prefix !== 'xmlns' &&
						nextNs?.get(prefix) !== ns
					) {
						out += ` xmlns:${prefix}="${escapeXmlAttr(ns)}"`;
						if (!cloned) {
							nextNs = nsMap ? new Map(nsMap) : new Map();
						}
						nextNs!.set(prefix, ns);
					}
				} else {
					const inherited = nextNs?.get('') ?? '';
					const skipBuiltInDefault =
						!inherited && ns === 'http://www.w3.org/1999/xhtml';
					if (inherited !== ns && !skipBuiltInDefault) {
						out += ` xmlns="${escapeXmlAttr(ns)}"`;
						if (!cloned) {
							nextNs = nsMap ? new Map(nsMap) : new Map();
						}
						nextNs!.set('', ns);
					}
				}
			} else if (colon < 0 && nextNs?.get('')) {
				out += ' xmlns=""';
				if (!cloned) {
					nextNs = nsMap ? new Map(nsMap) : new Map();
				}
				nextNs!.set('', '');
			}
			if (root.childNodes.length === 0) {
				return `${out}/>`;
			}
			out += '>';
			for (const child of root.childNodes) {
				out += this.serializeNode(child, nextNs);
			}
			out += `</${name}>`;
			return out;
		}
		let out = '';
		for (const child of root.childNodes) {
			out += this.serializeNode(child, nsMap);
		}
		return out;
	}
}

// ---------------------------------------------------------------------------
// VirtualAbortSignal & VirtualAbortController
// ---------------------------------------------------------------------------

export class VirtualAbortSignal extends VirtualEventTarget {
	private _aborted = false;
	private _reason: unknown = undefined;
	onabort: ((event: VirtualEvent) => void) | null = null;

	get aborted(): boolean {
		return this._aborted;
	}

	get reason(): unknown {
		return this._reason;
	}

	throwIfAborted(): void {
		if (this._aborted) {
			throw this._reason;
		}
	}

	/** @internal */
	_abort(reason?: unknown): void {
		if (this._aborted) return;
		this._aborted = true;
		this._reason =
			reason !== undefined
				? reason
				: new VirtualDOMException(
						'signal is aborted without reason',
						'AbortError',
					);
		const event = new VirtualEvent('abort');
		if (typeof this.onabort === 'function') {
			event.target = this;
			event.currentTarget = this;
			try {
				this.onabort.call(this, event);
			} finally {
				this.dispatchEvent(event);
			}
		} else {
			this.dispatchEvent(event);
		}
	}

	static abort(reason?: unknown): VirtualAbortSignal {
		const signal = new VirtualAbortSignal();
		signal._abort(reason);
		return signal;
	}

	static timeout(milliseconds: number): VirtualAbortSignal {
		const ms = Number(milliseconds);
		if (!Number.isFinite(ms) || ms < 0) {
			throw new TypeError(
				`Failed to execute 'timeout' on 'AbortSignal': invalid timeout ${ms}`,
			);
		}
		const signal = new VirtualAbortSignal();
		setTimeout(() => {
			signal._abort(
				new VirtualDOMException('signal timed out', 'TimeoutError'),
			);
		}, ms);
		return signal;
	}

	static any(signals: Iterable<VirtualAbortSignal>): VirtualAbortSignal {
		const list = Array.isArray(signals) ? signals : Array.from(signals);
		const composite = new VirtualAbortSignal();

		for (const sig of list) {
			if (sig.aborted) {
				composite._abort(sig.reason);
				return composite;
			}
		}

		const cleanups: (() => void)[] = [];
		const onSourceAbort = (source: VirtualAbortSignal): void => {
			for (const off of cleanups) {
				try {
					off();
				} catch {
					// Ignore removeEventListener errors during abort cleanup.
				}
			}
			cleanups.length = 0;
			composite._abort(source.reason);
		};

		for (const sig of list) {
			const handler = (): void => onSourceAbort(sig);
			sig.addEventListener('abort', handler);
			cleanups.push(() => sig.removeEventListener('abort', handler));
		}

		return composite;
	}
}

export class VirtualAbortController {
	readonly signal: VirtualAbortSignal;

	constructor() {
		this.signal = new VirtualAbortSignal();
	}

	abort(reason?: unknown): void {
		this.signal._abort(reason);
	}
}

// ---------------------------------------------------------------------------
// VirtualNodeFilter & VirtualTreeWalker
// ---------------------------------------------------------------------------

export const VirtualNodeFilter = {
	FILTER_ACCEPT: 1,
	FILTER_REJECT: 2,
	FILTER_SKIP: 3,
	SHOW_ALL: 0xffffffff,
	SHOW_ELEMENT: 0x1,
	SHOW_ATTRIBUTE: 0x2,
	SHOW_TEXT: 0x4,
	SHOW_CDATA_SECTION: 0x8,
	SHOW_ENTITY_REFERENCE: 0x10,
	SHOW_ENTITY: 0x20,
	SHOW_PROCESSING_INSTRUCTION: 0x40,
	SHOW_COMMENT: 0x80,
	SHOW_DOCUMENT: 0x100,
	SHOW_DOCUMENT_TYPE: 0x200,
	SHOW_DOCUMENT_FRAGMENT: 0x400,
	SHOW_NOTATION: 0x800,
} as const;

export type VirtualNodeFilterCallback =
	| ((node: VirtualNode) => number)
	| { acceptNode(node: VirtualNode): number }
	| null;

export class VirtualTreeWalker {
	readonly root: VirtualNode;
	readonly whatToShow: number;
	readonly filter: VirtualNodeFilterCallback;
	currentNode: VirtualNode;
	private _active = false;

	constructor(
		root: VirtualNode,
		whatToShow: number = VirtualNodeFilter.SHOW_ALL,
		filter: VirtualNodeFilterCallback = null,
	) {
		this.root = root;
		this.whatToShow = whatToShow >>> 0;
		this.filter = filter;
		this.currentNode = root;
	}

	private _filterNode(node: VirtualNode): number {
		if (this._active) {
			throw new VirtualDOMException(
				'TreeWalker filter is already active.',
				'InvalidStateError',
			);
		}
		const n = node.nodeType - 1;
		if (((1 << n) & this.whatToShow) === 0) {
			return VirtualNodeFilter.FILTER_SKIP;
		}
		if (!this.filter) {
			return VirtualNodeFilter.FILTER_ACCEPT;
		}
		this._active = true;
		try {
			const res =
				typeof this.filter === 'function'
					? this.filter(node)
					: this.filter.acceptNode(node);
			return Number(res);
		} finally {
			this._active = false;
		}
	}

	parentNode(): VirtualNode | null {
		let node: VirtualNode | null = this.currentNode;
		while (node && node !== this.root) {
			node = node.parentNode;
			if (
				node &&
				node !== this.root &&
				this._filterNode(node) === VirtualNodeFilter.FILTER_ACCEPT
			) {
				this.currentNode = node;
				return node;
			}
		}
		return null;
	}

	private _traverseChildren(first: boolean): VirtualNode | null {
		let node: VirtualNode | null = first
			? this.currentNode.firstChild
			: this.currentNode.lastChild;
		while (node) {
			const result = this._filterNode(node);
			if (result === VirtualNodeFilter.FILTER_ACCEPT) {
				this.currentNode = node;
				return node;
			}
			if (result === VirtualNodeFilter.FILTER_SKIP) {
				const child = first ? node.firstChild : node.lastChild;
				if (child) {
					node = child;
					continue;
				}
			}
			while (node) {
				const sibling = first ? node.nextSibling : node.previousSibling;
				if (sibling) {
					node = sibling;
					break;
				}
				const parent: VirtualNode | null = node.parentNode;
				if (!parent || parent === this.root || parent === this.currentNode) {
					return null;
				}
				node = parent;
			}
		}
		return null;
	}

	firstChild(): VirtualNode | null {
		return this._traverseChildren(true);
	}

	lastChild(): VirtualNode | null {
		return this._traverseChildren(false);
	}

	private _traverseSiblings(next: boolean): VirtualNode | null {
		let node: VirtualNode | null = this.currentNode;
		if (node === this.root) return null;

		while (node) {
			let sibling: VirtualNode | null = next
				? node.nextSibling
				: node.previousSibling;
			while (sibling) {
				node = sibling;
				const result = this._filterNode(node);
				if (result === VirtualNodeFilter.FILTER_ACCEPT) {
					this.currentNode = node;
					return node;
				}
				sibling = next ? node.firstChild : node.lastChild;
				if (result === VirtualNodeFilter.FILTER_REJECT || !sibling) {
					sibling = next ? node.nextSibling : node.previousSibling;
				}
			}
			node = node.parentNode;
			if (!node || node === this.root) return null;
			if (this._filterNode(node) === VirtualNodeFilter.FILTER_ACCEPT) {
				return null;
			}
		}
		return null;
	}

	previousSibling(): VirtualNode | null {
		return this._traverseSiblings(false);
	}

	nextSibling(): VirtualNode | null {
		return this._traverseSiblings(true);
	}

	previousNode(): VirtualNode | null {
		let node: VirtualNode = this.currentNode;
		while (node !== this.root) {
			let sibling: VirtualNode | null = node.previousSibling;
			while (sibling) {
				node = sibling;
				let result = this._filterNode(node);
				while (result !== VirtualNodeFilter.FILTER_REJECT && node.lastChild) {
					node = node.lastChild;
					result = this._filterNode(node);
				}
				if (result === VirtualNodeFilter.FILTER_ACCEPT) {
					this.currentNode = node;
					return node;
				}
				sibling = node.previousSibling;
			}
			const parent: VirtualNode | null = node.parentNode;
			if (node === this.root || !parent) return null;
			node = parent;
			if (this._filterNode(node) === VirtualNodeFilter.FILTER_ACCEPT) {
				this.currentNode = node;
				return node;
			}
		}
		return null;
	}

	nextNode(): VirtualNode | null {
		let node: VirtualNode = this.currentNode;
		let result: number = VirtualNodeFilter.FILTER_ACCEPT;

		while (true) {
			while (result !== VirtualNodeFilter.FILTER_REJECT && node.firstChild) {
				node = node.firstChild;
				result = this._filterNode(node);
				if (result === VirtualNodeFilter.FILTER_ACCEPT) {
					this.currentNode = node;
					return node;
				}
			}
			let sibling: VirtualNode | null = null;
			let temp: VirtualNode | null = node;
			while (temp) {
				if (temp === this.root) return null;
				sibling = temp.nextSibling;
				if (sibling) {
					node = sibling;
					break;
				}
				temp = temp.parentNode;
			}
			if (!sibling) return null;
			result = this._filterNode(node);
			if (result === VirtualNodeFilter.FILTER_ACCEPT) {
				this.currentNode = node;
				return node;
			}
		}
	}
}

const DOM_CORE_TAGS: [object, string][] = [
	[VirtualDOMException.prototype, 'DOMException'],
	[VirtualDOMRectReadOnly.prototype, 'DOMRectReadOnly'],
	[VirtualDOMRect.prototype, 'DOMRect'],
	[VirtualNodeList.prototype, 'NodeList'],
	[VirtualHTMLCollection.prototype, 'HTMLCollection'],
	[VirtualAttr.prototype, 'Attr'],
	[VirtualNamedNodeMap.prototype, 'NamedNodeMap'],
	[VirtualShadowRoot.prototype, 'ShadowRoot'],
	[VirtualRange.prototype, 'Range'],
	[VirtualDOMParser.prototype, 'DOMParser'],
	[VirtualXMLSerializer.prototype, 'XMLSerializer'],
	[VirtualAbortSignal.prototype, 'AbortSignal'],
	[VirtualAbortController.prototype, 'AbortController'],
	[VirtualTreeWalker.prototype, 'TreeWalker'],
];
for (const [proto, tag] of DOM_CORE_TAGS) {
	Object.defineProperty(proto, Symbol.toStringTag, {
		value: tag,
		configurable: true,
	});
}
