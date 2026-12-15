// Isolated Virtual DOM implementation with HTML parsing/serialization, DOM
// events (capture/target/bubble), MutationObserver, classList, dataset, inline
// style, and strict per-document isolation.

import {
	matchesParsedList,
	parseSelectorList,
	type SelectorElement,
} from './SelectorEngine';

export const NODE_TYPE = {
	ELEMENT_NODE: 1,
	TEXT_NODE: 3,
	COMMENT_NODE: 8,
	DOCUMENT_NODE: 9,
	DOCUMENT_FRAGMENT_NODE: 11,
} as const;

export const EVENT_PHASE = {
	NONE: 0,
	CAPTURING_PHASE: 1,
	AT_TARGET: 2,
	BUBBLING_PHASE: 3,
} as const;

export interface VirtualEventInit {
	bubbles?: boolean;
	cancelable?: boolean;
	composed?: boolean;
}

export interface VirtualCustomEventInit<T = unknown> extends VirtualEventInit {
	detail?: T;
}

export class VirtualEvent {
	readonly type: string;
	readonly bubbles: boolean;
	readonly cancelable: boolean;
	readonly composed: boolean;
	readonly timeStamp: number;
	readonly isTrusted: boolean = false;

	target: VirtualEventTarget | null = null;
	currentTarget: VirtualEventTarget | null = null;
	eventPhase: number = EVENT_PHASE.NONE;
	defaultPrevented = false;

	/** @internal */
	_propagationStopped = false;
	/** @internal */
	_immediatePropagationStopped = false;
	/** @internal */
	_path: VirtualEventTarget[] = [];

	constructor(type: string, init: VirtualEventInit = {}) {
		this.type = String(type);
		this.bubbles = Boolean(init.bubbles);
		this.cancelable = Boolean(init.cancelable);
		this.composed = Boolean(init.composed);
		this.timeStamp =
			typeof performance !== 'undefined' &&
			typeof performance.now === 'function'
				? performance.now()
				: Date.now();
	}

	get cancelBubble(): boolean {
		return this._propagationStopped;
	}

	set cancelBubble(value: boolean) {
		if (value) this._propagationStopped = true;
	}

	stopPropagation(): void {
		this._propagationStopped = true;
	}

	stopImmediatePropagation(): void {
		this._propagationStopped = true;
		this._immediatePropagationStopped = true;
	}

	preventDefault(): void {
		if (this.cancelable) {
			this.defaultPrevented = true;
		}
	}

	composedPath(): VirtualEventTarget[] {
		return this._path.slice();
	}
}

export class VirtualCustomEvent<T = unknown> extends VirtualEvent {
	readonly detail: T;

	constructor(type: string, init: VirtualCustomEventInit<T> = {}) {
		super(type, init);
		this.detail = (init.detail ?? null) as T;
	}
}

export type VirtualEventListener =
	((event: VirtualEvent) => void) | { handleEvent(event: VirtualEvent): void };

export interface AddEventListenerOptionsLike {
	capture?: boolean;
	once?: boolean;
	passive?: boolean;
}

interface ListenerEntry {
	listener: VirtualEventListener;
	capture: boolean;
	once: boolean;
	passive: boolean;
}

export class VirtualEventTarget {
	private listeners: Map<string, ListenerEntry[]> | null = null;

	addEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?: boolean | AddEventListenerOptionsLike,
	): void {
		if (!listener) return;
		const capture =
			typeof options === 'boolean' ? options : Boolean(options?.capture);
		const once = typeof options === 'object' && Boolean(options?.once);
		const passive = typeof options === 'object' && Boolean(options?.passive);

		if (!this.listeners) this.listeners = new Map();
		let list = this.listeners.get(type);
		if (!list) {
			list = [];
			this.listeners.set(type, list);
		}
		for (let i = 0; i < list.length; i++) {
			if (list[i].listener === listener && list[i].capture === capture) {
				return;
			}
		}
		list.push({ listener, capture, once, passive });
	}

	removeEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?: boolean | { capture?: boolean },
	): void {
		if (!listener || !this.listeners) return;
		const list = this.listeners.get(type);
		if (!list) return;
		const capture =
			typeof options === 'boolean' ? options : Boolean(options?.capture);
		for (let i = 0; i < list.length; i++) {
			if (list[i].listener === listener && list[i].capture === capture) {
				list.splice(i, 1);
				if (list.length === 0) this.listeners.delete(type);
				return;
			}
		}
	}

	/** @internal */
	_clearListeners(): void {
		this.listeners?.clear();
		this.listeners = null;
	}

	/** @internal */
	_invokeListeners(event: VirtualEvent, phase: number): void {
		if (!this.listeners) return;
		const list = this.listeners.get(event.type);
		if (!list || list.length === 0) return;

		const snapshot = list.slice();
		event.currentTarget = this;
		event.eventPhase = phase;

		for (let i = 0; i < snapshot.length; i++) {
			if (event._immediatePropagationStopped) break;
			const entry = snapshot[i];
			if (phase === EVENT_PHASE.CAPTURING_PHASE && !entry.capture) continue;
			if (phase === EVENT_PHASE.BUBBLING_PHASE && entry.capture) continue;

			if (entry.once) {
				this.removeEventListener(event.type, entry.listener, entry.capture);
			}
			if (typeof entry.listener === 'function') {
				entry.listener.call(this, event);
			} else {
				entry.listener.handleEvent(event);
			}
		}
	}

	dispatchEvent(event: VirtualEvent): boolean {
		const path: VirtualEventTarget[] = [this];
		let current: VirtualNode | null =
			this instanceof VirtualNode ? this.parentNode : null;
		while (current) {
			path.push(current);
			current = current.parentNode;
		}

		event.target = this;
		event._path = path;
		event._propagationStopped = false;
		event._immediatePropagationStopped = false;

		// Capture phase: outermost ancestor down to immediate parent.
		for (let i = path.length - 1; i >= 1; i--) {
			if (event._propagationStopped) break;
			path[i]._invokeListeners(event, EVENT_PHASE.CAPTURING_PHASE);
		}

		// Target phase.
		if (!event._propagationStopped) {
			this._invokeListeners(event, EVENT_PHASE.AT_TARGET);
		}

		// Bubble phase: immediate parent up to outermost ancestor.
		if (event.bubbles && !event._propagationStopped) {
			for (let i = 1; i < path.length; i++) {
				if (event._propagationStopped) break;
				path[i]._invokeListeners(event, EVENT_PHASE.BUBBLING_PHASE);
			}
		}

		event.currentTarget = null;
		event.eventPhase = EVENT_PHASE.NONE;
		return !event.defaultPrevented;
	}
}

export interface VirtualMutationRecord {
	readonly type: 'childList' | 'attributes' | 'characterData';
	readonly target: VirtualNode;
	readonly addedNodes: readonly VirtualNode[];
	readonly removedNodes: readonly VirtualNode[];
	readonly previousSibling: VirtualNode | null;
	readonly nextSibling: VirtualNode | null;
	readonly attributeName: string | null;
	readonly oldValue: string | null;
}

export interface VirtualMutationObserverInit {
	childList?: boolean;
	attributes?: boolean;
	characterData?: boolean;
	subtree?: boolean;
	attributeOldValue?: boolean;
	characterDataOldValue?: boolean;
	attributeFilter?: string[];
}

export type VirtualMutationCallback = (
	records: VirtualMutationRecord[],
	observer: VirtualMutationObserver,
) => void;

interface ObserverRegistration {
	observer: VirtualMutationObserver;
	target: VirtualNode;
	options: VirtualMutationObserverInit;
	filterSet: Set<string> | null;
}

export class VirtualMutationObserver {
	private readonly callback: VirtualMutationCallback;
	private queue: VirtualMutationRecord[] = [];
	private scheduled = false;
	private registrations: ObserverRegistration[] = [];

	constructor(callback: VirtualMutationCallback) {
		this.callback = callback;
	}

	observe(
		target: VirtualNode,
		options: VirtualMutationObserverInit = {},
	): void {
		const normalized: VirtualMutationObserverInit = {
			childList: Boolean(options.childList),
			attributes:
				options.attributes !== undefined
					? Boolean(options.attributes)
					: Boolean(options.attributeOldValue || options.attributeFilter),
			characterData:
				options.characterData !== undefined
					? Boolean(options.characterData)
					: Boolean(options.characterDataOldValue),
			subtree: Boolean(options.subtree),
			attributeOldValue: Boolean(options.attributeOldValue),
			characterDataOldValue: Boolean(options.characterDataOldValue),
			attributeFilter: options.attributeFilter
				? options.attributeFilter.map((a) => a.toLowerCase())
				: undefined,
		};

		if (
			!normalized.childList &&
			!normalized.attributes &&
			!normalized.characterData
		) {
			throw new TypeError(
				'MutationObserver.observe requires at least one of childList, attributes, or characterData',
			);
		}

		// Replace existing registration on the same target if present.
		const existingIdx = this.registrations.findIndex(
			(r) => r.target === target,
		);
		const reg: ObserverRegistration = {
			observer: this,
			target,
			options: normalized,
			filterSet: normalized.attributeFilter
				? new Set(normalized.attributeFilter)
				: null,
		};

		if (existingIdx >= 0) {
			target._removeObserver(this.registrations[existingIdx]);
			this.registrations[existingIdx] = reg;
		} else {
			this.registrations.push(reg);
		}
		target._addObserver(reg);
	}

	disconnect(): void {
		for (const reg of this.registrations) {
			reg.target._removeObserver(reg);
		}
		this.registrations = [];
		this.queue = [];
		this.scheduled = false;
	}

	takeRecords(): VirtualMutationRecord[] {
		const out = this.queue;
		this.queue = [];
		return out;
	}

	/** @internal */
	_enqueue(record: VirtualMutationRecord): void {
		this.queue.push(record);
		if (!this.scheduled) {
			this.scheduled = true;
			queueMicrotask(() => {
				this.scheduled = false;
				if (this.queue.length === 0) return;
				const records = this.takeRecords();
				this.callback(records, this);
			});
		}
	}
}

export interface VirtualDOMRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

export type DocumentMutationEvent =
	| { kind: 'createElement'; nodeId: number; tagName: string }
	| { kind: 'createText'; nodeId: number; data: string }
	| { kind: 'setAttribute'; nodeId: number; name: string; value: string }
	| { kind: 'removeAttribute'; nodeId: number; name: string }
	| { kind: 'append'; parentId: number; childId: number }
	| { kind: 'insertBefore'; parentId: number; childId: number; refId: number }
	| { kind: 'remove'; parentId: number; childId: number }
	| { kind: 'setText'; nodeId: number; data: string }
	| { kind: 'setStyle'; nodeId: number; name: string; value: string };

export type DocumentMutationSink = (event: DocumentMutationEvent) => void;
export type GeometryReader = (
	nodeId: number,
) => { x: number; y: number; width: number; height: number } | null;

function notifyObservers(
	target: VirtualNode,
	record: VirtualMutationRecord,
): void {
	let current: VirtualNode | null = target;
	let isSubtree = false;
	const notified = new Set<VirtualMutationObserver>();

	while (current) {
		const regs = current._observers;
		if (regs && regs.length > 0) {
			for (let i = 0; i < regs.length; i++) {
				const reg = regs[i];
				if (isSubtree && !reg.options.subtree) continue;
				if (notified.has(reg.observer)) continue;

				if (record.type === 'childList' && !reg.options.childList) continue;
				if (record.type === 'attributes') {
					if (!reg.options.attributes) continue;
					if (
						reg.filterSet &&
						record.attributeName &&
						!reg.filterSet.has(record.attributeName)
					) {
						continue;
					}
				}
				if (record.type === 'characterData' && !reg.options.characterData) {
					continue;
				}

				notified.add(reg.observer);
				const delivered: VirtualMutationRecord = {
					...record,
					oldValue:
						(record.type === 'attributes' && reg.options.attributeOldValue) ||
						(record.type === 'characterData' &&
							reg.options.characterDataOldValue)
							? record.oldValue
							: null,
				};
				reg.observer._enqueue(delivered);
			}
		}
		current = current.parentNode;
		isSubtree = true;
	}
}

export abstract class VirtualNode extends VirtualEventTarget {
	readonly nodeId: number;
	abstract readonly nodeType: number;
	abstract readonly nodeName: string;

	readonly ownerDocument: VirtualDocument | null;
	parentNode: VirtualNode | null = null;
	readonly childNodes: VirtualNode[] = [];

	/** @internal */
	_observers: ObserverRegistration[] | null = null;
	/** @internal */
	_prevSibling: VirtualNode | null = null;
	/** @internal */
	_nextSibling: VirtualNode | null = null;

	protected constructor(ownerDocument: VirtualDocument | null, nodeId: number) {
		super();
		this.ownerDocument = ownerDocument;
		this.nodeId = nodeId;
	}

	/** @internal */
	_addObserver(reg: ObserverRegistration): void {
		if (!this._observers) this._observers = [];
		this._observers.push(reg);
	}

	/** @internal */
	_removeObserver(reg: ObserverRegistration): void {
		if (!this._observers) return;
		const idx = this._observers.indexOf(reg);
		if (idx >= 0) this._observers.splice(idx, 1);
	}

	/** @internal */
	_getOwningDocument(): VirtualDocument {
		if (this.nodeType === NODE_TYPE.DOCUMENT_NODE) {
			return this as unknown as VirtualDocument;
		}
		return this.ownerDocument!;
	}

	get parentElement(): VirtualElement | null {
		return this.parentNode instanceof VirtualElement ? this.parentNode : null;
	}

	get firstChild(): VirtualNode | null {
		return this.childNodes.length > 0 ? this.childNodes[0] : null;
	}

	get lastChild(): VirtualNode | null {
		return this.childNodes.length > 0
			? this.childNodes[this.childNodes.length - 1]
			: null;
	}

	get previousSibling(): VirtualNode | null {
		return this._prevSibling;
	}

	get nextSibling(): VirtualNode | null {
		return this._nextSibling;
	}

	get isConnected(): boolean {
		if (this.nodeType === NODE_TYPE.DOCUMENT_NODE) return true;
		let cur: VirtualNode | null = this.parentNode;
		while (cur) {
			if (cur.nodeType === NODE_TYPE.DOCUMENT_NODE) return true;
			cur = cur.parentNode;
		}
		return false;
	}

	hasChildNodes(): boolean {
		return this.childNodes.length > 0;
	}

	contains(other: VirtualNode | null): boolean {
		if (!other) return false;
		let cur: VirtualNode | null = other;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentNode;
		}
		return false;
	}

	abstract get textContent(): string;
	abstract set textContent(value: string);
	abstract cloneNode(deep?: boolean): VirtualNode;

	private assertSameDocument(child: VirtualNode): void {
		const myDoc = this._getOwningDocument();
		const childDoc = child._getOwningDocument();
		if (myDoc !== childDoc) {
			throw new Error(
				'Cross-document node access denied: node belongs to a different VirtualDocument',
			);
		}
		if (
			this.nodeType === NODE_TYPE.TEXT_NODE ||
			this.nodeType === NODE_TYPE.COMMENT_NODE
		) {
			throw new Error(
				'HierarchyRequestError: text and comment nodes cannot have children',
			);
		}
		if (child.nodeType === NODE_TYPE.DOCUMENT_NODE) {
			throw new Error(
				'HierarchyRequestError: cannot insert a VirtualDocument node',
			);
		}
		if (child === this || child.contains(this)) {
			throw new Error('HierarchyRequestError: cannot insert an ancestor node');
		}
	}

	appendChild<T extends VirtualNode>(node: T): T {
		return this.insertBefore(node, null);
	}

	insertBefore<T extends VirtualNode>(
		node: T,
		referenceNode: VirtualNode | null,
	): T {
		this.assertSameDocument(node);
		const doc = this._getOwningDocument();

		let refIndex = this.childNodes.length;
		if (referenceNode !== null) {
			refIndex = this.childNodes.indexOf(referenceNode);
			if (refIndex < 0) {
				throw new Error(
					'NotFoundError: referenceNode is not a child of this node',
				);
			}
			if (node === referenceNode) {
				return node;
			}
		}

		if (node instanceof VirtualDocumentFragment) {
			const moving = node.childNodes.slice();
			if (moving.length === 0) return node;
			const prevSibling = refIndex > 0 ? this.childNodes[refIndex - 1] : null;
			const nextSibling = referenceNode;

			node.childNodes.length = 0;
			for (let i = 0; i < moving.length; i++) {
				const child = moving[i];
				child.parentNode = this;
				child._prevSibling = i === 0 ? prevSibling : moving[i - 1];
				child._nextSibling =
					i === moving.length - 1 ? nextSibling : moving[i + 1];
			}
			if (prevSibling) prevSibling._nextSibling = moving[0];
			if (nextSibling) nextSibling._prevSibling = moving[moving.length - 1];
			this.childNodes.splice(refIndex, 0, ...moving);

			if (this.isConnected) {
				for (const child of moving) {
					doc._onSubtreeConnected(child);
					if (referenceNode) {
						doc._emitMutation({
							kind: 'insertBefore',
							parentId: this.nodeId,
							childId: child.nodeId,
							refId: referenceNode.nodeId,
						});
					} else {
						doc._emitMutation({
							kind: 'append',
							parentId: this.nodeId,
							childId: child.nodeId,
						});
					}
				}
			}

			notifyObservers(this, {
				type: 'childList',
				target: this,
				addedNodes: moving,
				removedNodes: [],
				previousSibling: prevSibling,
				nextSibling,
				attributeName: null,
				oldValue: null,
			});
			return node;
		}

		if (node.parentNode) {
			node.parentNode.removeChild(node);
			if (referenceNode !== null) {
				refIndex = this.childNodes.indexOf(referenceNode);
			} else {
				refIndex = this.childNodes.length;
			}
		}

		const prevSibling = refIndex > 0 ? this.childNodes[refIndex - 1] : null;
		const nextSibling = referenceNode;

		node.parentNode = this;
		node._prevSibling = prevSibling;
		node._nextSibling = nextSibling;
		if (prevSibling) prevSibling._nextSibling = node;
		if (nextSibling) nextSibling._prevSibling = node;
		this.childNodes.splice(refIndex, 0, node);

		if (this.isConnected) {
			doc._onSubtreeConnected(node);
			if (referenceNode) {
				doc._emitMutation({
					kind: 'insertBefore',
					parentId: this.nodeId,
					childId: node.nodeId,
					refId: referenceNode.nodeId,
				});
			} else {
				doc._emitMutation({
					kind: 'append',
					parentId: this.nodeId,
					childId: node.nodeId,
				});
			}
		}

		notifyObservers(this, {
			type: 'childList',
			target: this,
			addedNodes: [node],
			removedNodes: [],
			previousSibling: prevSibling,
			nextSibling,
			attributeName: null,
			oldValue: null,
		});

		return node;
	}

	removeChild<T extends VirtualNode>(child: T): T {
		const idx = this.childNodes.indexOf(child);
		if (idx < 0) {
			throw new Error('NotFoundError: child is not a child of this node');
		}
		const prevSibling = child._prevSibling;
		const nextSibling = child._nextSibling;
		const wasConnected = this.isConnected;
		const doc = this._getOwningDocument();

		this.childNodes.splice(idx, 1);
		if (prevSibling) prevSibling._nextSibling = nextSibling;
		if (nextSibling) nextSibling._prevSibling = prevSibling;
		child._prevSibling = null;
		child._nextSibling = null;
		child.parentNode = null;

		if (wasConnected) {
			doc._onSubtreeDisconnected(child);
			doc._emitMutation({
				kind: 'remove',
				parentId: this.nodeId,
				childId: child.nodeId,
			});
		}

		notifyObservers(this, {
			type: 'childList',
			target: this,
			addedNodes: [],
			removedNodes: [child],
			previousSibling: prevSibling,
			nextSibling,
			attributeName: null,
			oldValue: null,
		});

		return child;
	}

	replaceChild<T extends VirtualNode>(newChild: VirtualNode, oldChild: T): T {
		if (newChild === oldChild) return oldChild;
		this.insertBefore(newChild, oldChild);
		return this.removeChild(oldChild);
	}

	remove(): void {
		if (this.parentNode) {
			this.parentNode.removeChild(this);
		}
	}
}

export class VirtualText extends VirtualNode {
	readonly nodeType = NODE_TYPE.TEXT_NODE;
	readonly nodeName = '#text';
	private _data: string;

	constructor(ownerDocument: VirtualDocument, nodeId: number, data: string) {
		super(ownerDocument, nodeId);
		this._data = data;
	}

	get data(): string {
		return this._data;
	}

	set data(value: string) {
		const next = String(value);
		const old = this._data;
		if (next === old) return;
		this._data = next;
		this.ownerDocument?._emitMutation({
			kind: 'setText',
			nodeId: this.nodeId,
			data: next,
		});
		notifyObservers(this, {
			type: 'characterData',
			target: this,
			addedNodes: [],
			removedNodes: [],
			previousSibling: null,
			nextSibling: null,
			attributeName: null,
			oldValue: old,
		});
	}

	get textContent(): string {
		return this._data;
	}

	set textContent(value: string) {
		this.data = value;
	}

	cloneNode(): VirtualText {
		return this.ownerDocument!.createTextNode(this._data);
	}
}

export class VirtualComment extends VirtualNode {
	readonly nodeType = NODE_TYPE.COMMENT_NODE;
	readonly nodeName = '#comment';
	private _data: string;

	constructor(ownerDocument: VirtualDocument, nodeId: number, data: string) {
		super(ownerDocument, nodeId);
		this._data = data;
	}

	get data(): string {
		return this._data;
	}

	set data(value: string) {
		const next = String(value);
		const old = this._data;
		if (next === old) return;
		this._data = next;
		notifyObservers(this, {
			type: 'characterData',
			target: this,
			addedNodes: [],
			removedNodes: [],
			previousSibling: null,
			nextSibling: null,
			attributeName: null,
			oldValue: old,
		});
	}

	get textContent(): string {
		return this._data;
	}

	set textContent(value: string) {
		this.data = value;
	}

	cloneNode(): VirtualComment {
		return this.ownerDocument!.createComment(this._data);
	}
}

export class VirtualDocumentFragment extends VirtualNode {
	readonly nodeType = NODE_TYPE.DOCUMENT_FRAGMENT_NODE;
	readonly nodeName = '#document-fragment';

	constructor(ownerDocument: VirtualDocument, nodeId: number) {
		super(ownerDocument, nodeId);
	}

	get textContent(): string {
		return collectText(this);
	}

	set textContent(value: string) {
		replaceWithText(this, value);
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	cloneNode(deep = false): VirtualDocumentFragment {
		const frag = this.ownerDocument!.createDocumentFragment();
		if (deep) {
			for (const child of this.childNodes) {
				frag.appendChild(child.cloneNode(true));
			}
		}
		return frag;
	}
}

export class VirtualTokenList implements Iterable<string> {
	constructor(private readonly element: VirtualElement) {}

	private getTokens(): string[] {
		const raw = this.element.getAttribute('class');
		if (!raw) return [];
		const trimmed = raw.trim();
		if (!trimmed) return [];
		return trimmed.split(/\s+/);
	}

	private setTokens(tokens: string[]): void {
		if (tokens.length === 0) {
			this.element.removeAttribute('class');
		} else {
			this.element.setAttribute('class', tokens.join(' '));
		}
	}

	get length(): number {
		return this.getTokens().length;
	}

	get value(): string {
		return this.element.getAttribute('class') ?? '';
	}

	set value(v: string) {
		this.element.setAttribute('class', v);
	}

	item(index: number): string | null {
		const tokens = this.getTokens();
		return index >= 0 && index < tokens.length ? tokens[index] : null;
	}

	contains(token: string): boolean {
		return this.getTokens().includes(token);
	}

	add(...tokens: string[]): void {
		const current = this.getTokens();
		let changed = false;
		for (const token of tokens) {
			if (!token || /\s/.test(token)) {
				throw new Error(
					`InvalidCharacterError: invalid class token '${token}'`,
				);
			}
			if (!current.includes(token)) {
				current.push(token);
				changed = true;
			}
		}
		if (changed) this.setTokens(current);
	}

	remove(...tokens: string[]): void {
		const current = this.getTokens();
		const next = current.filter((t) => !tokens.includes(t));
		if (next.length !== current.length) this.setTokens(next);
	}

	toggle(token: string, force?: boolean): boolean {
		const has = this.contains(token);
		if (force === true) {
			if (!has) this.add(token);
			return true;
		}
		if (force === false) {
			if (has) this.remove(token);
			return false;
		}
		if (has) {
			this.remove(token);
			return false;
		}
		this.add(token);
		return true;
	}

	replace(oldToken: string, newToken: string): boolean {
		const current = this.getTokens();
		const idx = current.indexOf(oldToken);
		if (idx < 0) return false;
		current[idx] = newToken;
		this.setTokens(Array.from(new Set(current)));
		return true;
	}

	toString(): string {
		return this.value;
	}

	[Symbol.iterator](): Iterator<string> {
		return this.getTokens()[Symbol.iterator]();
	}
}

function camelToKebab(prop: string): string {
	if (prop.startsWith('--')) return prop;
	return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(name: string): string {
	return name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export interface StylePropertyEntry {
	value: string;
	important: boolean;
}

export class VirtualStyleDeclaration {
	private props = new Map<string, StylePropertyEntry>();
	private syncing = false;

	constructor(private readonly element: VirtualElement) {}

	/** @internal */
	_syncFromAttribute(raw: string | null): void {
		if (this.syncing) return;
		this.props.clear();
		if (!raw) return;
		const parts = splitCssDeclarations(raw);
		for (const part of parts) {
			const colon = part.indexOf(':');
			if (colon < 0) continue;
			const name = part.slice(0, colon).trim().toLowerCase();
			let val = part.slice(colon + 1).trim();
			if (!name || !val) continue;
			let important = false;
			if (/!\s*important$/i.test(val)) {
				important = true;
				val = val.replace(/!\s*important$/i, '').trim();
			}
			this.props.set(name, { value: val, important });
		}
	}

	private syncToAttribute(): void {
		this.syncing = true;
		try {
			const text = this.cssText;
			if (!text) {
				this.element.removeAttribute('style');
			} else {
				this.element.setAttribute('style', text);
			}
		} finally {
			this.syncing = false;
		}
	}

	get length(): number {
		return this.props.size;
	}

	item(index: number): string {
		let i = 0;
		for (const key of this.props.keys()) {
			if (i === index) return key;
			i++;
		}
		return '';
	}

	get cssText(): string {
		const out: string[] = [];
		for (const [k, entry] of this.props) {
			out.push(`${k}: ${entry.value}${entry.important ? ' !important' : ''};`);
		}
		return out.join(' ');
	}

	set cssText(text: string) {
		this._syncFromAttribute(text);
		this.syncToAttribute();
	}

	setProperty(name: string, value: string, priority = ''): void {
		const prop = name.startsWith('--') ? name : name.toLowerCase();
		const trimmed = String(value).trim();
		if (!trimmed) {
			this.removeProperty(prop);
			return;
		}
		let val = trimmed;
		let important = priority.toLowerCase() === 'important';
		if (/!\s*important$/i.test(val)) {
			important = true;
			val = val.replace(/!\s*important$/i, '').trim();
		}
		this.props.set(prop, { value: val, important });
		this.element.ownerDocument?._emitMutation({
			kind: 'setStyle',
			nodeId: this.element.nodeId,
			name: prop,
			value: important ? `${val} !important` : val,
		});
		this.syncToAttribute();
	}

	getPropertyValue(name: string): string {
		const prop = name.startsWith('--') ? name : name.toLowerCase();
		return this.props.get(prop)?.value ?? '';
	}

	getPropertyPriority(name: string): string {
		const prop = name.startsWith('--') ? name : name.toLowerCase();
		return this.props.get(prop)?.important ? 'important' : '';
	}

	removeProperty(name: string): string {
		const prop = name.startsWith('--') ? name : name.toLowerCase();
		const prev = this.props.get(prop)?.value ?? '';
		if (this.props.delete(prop)) {
			this.element.ownerDocument?._emitMutation({
				kind: 'setStyle',
				nodeId: this.element.nodeId,
				name: prop,
				value: '',
			});
			this.syncToAttribute();
		}
		return prev;
	}

	entries(): IterableIterator<[string, StylePropertyEntry]> {
		return this.props.entries();
	}

	[key: string]: any;
}

function createStyleProxy(element: VirtualElement): VirtualStyleDeclaration {
	const target = new VirtualStyleDeclaration(element);
	return new Proxy(target, {
		get(obj, prop, receiver) {
			if (typeof prop === 'string' && !(prop in obj)) {
				return obj.getPropertyValue(camelToKebab(prop));
			}
			const value = Reflect.get(obj, prop, receiver);
			return typeof value === 'function' ? value.bind(obj) : value;
		},
		set(obj, prop, value, receiver) {
			if (typeof prop === 'string' && !(prop in obj)) {
				obj.setProperty(camelToKebab(prop), String(value));
				return true;
			}
			return Reflect.set(obj, prop, value, receiver);
		},
	});
}

function createDatasetProxy(element: VirtualElement): Record<string, string> {
	return new Proxy<Record<string, string>>(Object.create(null), {
		get(_target, prop) {
			if (typeof prop !== 'string') return undefined;
			const attr = `data-${camelToKebab(prop)}`;
			const val = element.getAttribute(attr);
			return val === null ? undefined : val;
		},
		set(_target, prop, value) {
			if (typeof prop !== 'string') return false;
			const attr = `data-${camelToKebab(prop)}`;
			element.setAttribute(attr, String(value));
			return true;
		},
		deleteProperty(_target, prop) {
			if (typeof prop !== 'string') return false;
			const attr = `data-${camelToKebab(prop)}`;
			element.removeAttribute(attr);
			return true;
		},
		has(_target, prop) {
			if (typeof prop !== 'string') return false;
			return element.hasAttribute(`data-${camelToKebab(prop)}`);
		},
		ownKeys() {
			return element
				.getAttributeNames()
				.filter((n) => n.startsWith('data-'))
				.map((n) => kebabToCamel(n.slice(5)));
		},
		getOwnPropertyDescriptor(_target, prop) {
			if (typeof prop !== 'string') return undefined;
			const val = element.getAttribute(`data-${camelToKebab(prop)}`);
			if (val === null) return undefined;
			return {
				enumerable: true,
				configurable: true,
				writable: true,
				value: val,
			};
		},
	});
}

function splitCssDeclarations(raw: string): string[] {
	const out: string[] = [];
	let start = 0;
	let quote = '';
	let parens = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '(') parens++;
		else if (ch === ')' && parens > 0) parens--;
		else if (ch === ';' && parens === 0) {
			out.push(raw.slice(start, i));
			start = i + 1;
		}
	}
	if (start < raw.length) out.push(raw.slice(start));
	return out;
}

export class VirtualElement extends VirtualNode implements SelectorElement {
	readonly nodeType = NODE_TYPE.ELEMENT_NODE;
	readonly localName: string;
	readonly tagName: string;
	readonly nodeName: string;

	private readonly attrs = new Map<string, string>();
	private _classList: VirtualTokenList | null = null;
	private _style: VirtualStyleDeclaration | null = null;
	private _dataset: Record<string, string> | null = null;

	constructor(ownerDocument: VirtualDocument, nodeId: number, tagName: string) {
		super(ownerDocument, nodeId);
		this.localName = tagName.toLowerCase();
		this.tagName = tagName.toUpperCase();
		this.nodeName = this.tagName;
	}

	get id(): string {
		return this.attrs.get('id') ?? '';
	}

	set id(value: string) {
		this.setAttribute('id', value);
	}

	get className(): string {
		return this.attrs.get('class') ?? '';
	}

	set className(value: string) {
		this.setAttribute('class', value);
	}

	get classList(): VirtualTokenList {
		if (!this._classList) this._classList = new VirtualTokenList(this);
		return this._classList;
	}

	get style(): VirtualStyleDeclaration {
		if (!this._style) {
			this._style = createStyleProxy(this);
			const raw = this.attrs.get('style');
			if (raw) this._style._syncFromAttribute(raw);
		}
		return this._style;
	}

	get dataset(): Record<string, string> {
		if (!this._dataset) this._dataset = createDatasetProxy(this);
		return this._dataset;
	}

	get attributes(): ReadonlyMap<string, string> {
		return this.attrs;
	}

	hasClass(token: string): boolean {
		const raw = this.attrs.get('class');
		if (!raw) return false;
		const trimmed = raw.trim();
		if (!trimmed) return false;
		return trimmed.split(/\s+/).includes(token);
	}

	getAttribute(name: string): string | null {
		const val = this.attrs.get(name.toLowerCase());
		return val === undefined ? null : val;
	}

	hasAttribute(name: string): boolean {
		return this.attrs.has(name.toLowerCase());
	}

	getAttributeNames(): string[] {
		return Array.from(this.attrs.keys());
	}

	setAttribute(name: string, value: string): void {
		const key = name.toLowerCase();
		const next = String(value);
		const prev = this.attrs.has(key) ? this.attrs.get(key)! : null;
		if (prev === next) return;

		this.attrs.set(key, next);
		if (key === 'id' && this.isConnected) {
			this.ownerDocument?._updateIdIndex(this, prev, next);
		}
		if (key === 'style' && this._style) {
			this._style._syncFromAttribute(next);
		}

		this.ownerDocument?._emitMutation({
			kind: 'setAttribute',
			nodeId: this.nodeId,
			name: key,
			value: next,
		});

		notifyObservers(this, {
			type: 'attributes',
			target: this,
			addedNodes: [],
			removedNodes: [],
			previousSibling: null,
			nextSibling: null,
			attributeName: key,
			oldValue: prev,
		});
	}

	removeAttribute(name: string): void {
		const key = name.toLowerCase();
		if (!this.attrs.has(key)) return;
		const prev = this.attrs.get(key)!;
		this.attrs.delete(key);

		if (key === 'id' && this.isConnected) {
			this.ownerDocument?._updateIdIndex(this, prev, null);
		}
		if (key === 'style' && this._style) {
			this._style._syncFromAttribute(null);
		}

		this.ownerDocument?._emitMutation({
			kind: 'removeAttribute',
			nodeId: this.nodeId,
			name: key,
		});

		notifyObservers(this, {
			type: 'attributes',
			target: this,
			addedNodes: [],
			removedNodes: [],
			previousSibling: null,
			nextSibling: null,
			attributeName: key,
			oldValue: prev,
		});
	}

	toggleAttribute(name: string, force?: boolean): boolean {
		const has = this.hasAttribute(name);
		if (force === true) {
			if (!has) this.setAttribute(name, '');
			return true;
		}
		if (force === false) {
			if (has) this.removeAttribute(name);
			return false;
		}
		if (has) {
			this.removeAttribute(name);
			return false;
		}
		this.setAttribute(name, '');
		return true;
	}

	get children(): VirtualElement[] {
		const out: VirtualElement[] = [];
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) out.push(child);
		}
		return out;
	}

	get childElementCount(): number {
		let count = 0;
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) count++;
		}
		return count;
	}

	get firstElementChild(): VirtualElement | null {
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get lastElementChild(): VirtualElement | null {
		for (let i = this.childNodes.length - 1; i >= 0; i--) {
			const child = this.childNodes[i];
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get previousElementSibling(): VirtualElement | null {
		let cur = this._prevSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._prevSibling;
		}
		return null;
	}

	get nextElementSibling(): VirtualElement | null {
		let cur = this._nextSibling;
		while (cur) {
			if (cur instanceof VirtualElement) return cur;
			cur = cur._nextSibling;
		}
		return null;
	}

	get textContent(): string {
		return collectText(this);
	}

	set textContent(value: string) {
		replaceWithText(this, value);
	}

	get innerHTML(): string {
		return serializeChildren(this);
	}

	set innerHTML(html: string) {
		while (this.childNodes.length > 0) {
			this.removeChild(this.childNodes[0]);
		}
		const fragment = parseHTMLFragment(html, this.ownerDocument!);
		this.appendChild(fragment);
	}

	get outerHTML(): string {
		return serializeNode(this);
	}

	set outerHTML(html: string) {
		if (!this.parentNode) return;
		const fragment = parseHTMLFragment(html, this.ownerDocument!);
		this.parentNode.insertBefore(fragment, this);
		this.parentNode.removeChild(this);
	}

	matches(selector: string): boolean {
		return matchesParsedList(this, parseSelectorList(selector));
	}

	closest(selector: string): VirtualElement | null {
		const parsed = parseSelectorList(selector);
		if (matchesParsedList(this, parsed)) return this;
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (matchesParsedList(cur, parsed)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	getElementsByClassName(classNames: string): VirtualElement[] {
		return getElementsByClassNameIn(this, classNames);
	}

	getElementsByTagName(tagName: string): VirtualElement[] {
		return getElementsByTagNameIn(this, tagName);
	}

	getBoundingClientRect(): VirtualDOMRect {
		const geom = this.ownerDocument?._readGeometry(this.nodeId);
		const x = geom?.x ?? 0;
		const y = geom?.y ?? 0;
		const width = geom?.width ?? 0;
		const height = geom?.height ?? 0;
		return {
			x,
			y,
			width,
			height,
			top: y,
			left: x,
			right: x + width,
			bottom: y + height,
		};
	}

	cloneNode(deep = false): VirtualElement {
		const clone = this.ownerDocument!.createElement(this.localName);
		for (const [k, v] of this.attrs) {
			clone.setAttribute(k, v);
		}
		if (deep) {
			for (const child of this.childNodes) {
				clone.appendChild(child.cloneNode(true));
			}
		}
		return clone;
	}
}

export interface VirtualDocumentOptions {
	url?: string;
}

export class VirtualDocument extends VirtualNode {
	readonly nodeType = NODE_TYPE.DOCUMENT_NODE;
	readonly nodeName = '#document';
	readonly url: string;
	readonly origin: string;
	readyState: 'loading' | 'interactive' | 'complete' = 'complete';

	private nextNodeId = 1;
	private readonly idIndex = new Map<string, VirtualElement[]>();
	private readonly nodesById = new Map<number, VirtualNode>();
	private mutationSink: DocumentMutationSink | null = null;
	private geometryReader: GeometryReader | null = null;
	private disposed = false;

	constructor(options: VirtualDocumentOptions = {}) {
		super(null, 0);
		this.url = options.url ?? 'about:blank';
		this.origin = parseOrigin(this.url);
		this.nodesById.set(0, this);
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	private allocateId(): number {
		return this.nextNodeId++;
	}

	setMutationSink(sink: DocumentMutationSink | null): void {
		this.mutationSink = sink;
	}

	setGeometryReader(reader: GeometryReader | null): void {
		this.geometryReader = reader;
	}

	/** @internal */
	_emitMutation(event: DocumentMutationEvent): void {
		if (!this.disposed && this.mutationSink) {
			this.mutationSink(event);
		}
	}

	/** @internal */
	_readGeometry(
		nodeId: number,
	): { x: number; y: number; width: number; height: number } | null {
		return this.geometryReader ? this.geometryReader(nodeId) : null;
	}

	getNodeById(nodeId: number): VirtualNode | null {
		return this.nodesById.get(nodeId) ?? null;
	}

	get documentElement(): VirtualElement | null {
		for (const child of this.childNodes) {
			if (child instanceof VirtualElement) return child;
		}
		return null;
	}

	get head(): VirtualElement | null {
		const root = this.documentElement;
		if (!root) return null;
		for (const child of root.childNodes) {
			if (child instanceof VirtualElement && child.localName === 'head') {
				return child;
			}
		}
		return null;
	}

	get body(): VirtualElement | null {
		const root = this.documentElement;
		if (!root) return null;
		for (const child of root.childNodes) {
			if (child instanceof VirtualElement && child.localName === 'body') {
				return child;
			}
		}
		return null;
	}

	get title(): string {
		const titleEl = this.querySelector('title');
		return titleEl ? titleEl.textContent.trim() : '';
	}

	set title(value: string) {
		let titleEl = this.querySelector('title');
		if (!titleEl) {
			const head = this.head;
			if (!head) return;
			titleEl = this.createElement('title');
			head.appendChild(titleEl);
		}
		titleEl.textContent = value;
	}

	get textContent(): string {
		return '';
	}

	set textContent(_value: string) {
		// Setting document.textContent is a no-op per the DOM specification.
	}

	createElement(tagName: string): VirtualElement {
		const id = this.allocateId();
		const el = new VirtualElement(this, id, tagName);
		this.nodesById.set(id, el);
		this._emitMutation({
			kind: 'createElement',
			nodeId: id,
			tagName: el.localName,
		});
		return el;
	}

	createTextNode(data: string): VirtualText {
		const id = this.allocateId();
		const text = new VirtualText(this, id, String(data));
		this.nodesById.set(id, text);
		this._emitMutation({
			kind: 'createText',
			nodeId: id,
			data: text.data,
		});
		return text;
	}

	createComment(data: string): VirtualComment {
		const id = this.allocateId();
		const comment = new VirtualComment(this, id, String(data));
		this.nodesById.set(id, comment);
		return comment;
	}

	createDocumentFragment(): VirtualDocumentFragment {
		const id = this.allocateId();
		const frag = new VirtualDocumentFragment(this, id);
		this.nodesById.set(id, frag);
		return frag;
	}

	createMutationObserver(
		callback: VirtualMutationCallback,
	): VirtualMutationObserver {
		return new VirtualMutationObserver(callback);
	}

	getElementById(id: string): VirtualElement | null {
		if (!id) return null;
		const list = this.idIndex.get(id);
		return list && list.length > 0 ? list[0] : null;
	}

	getElementsByClassName(classNames: string): VirtualElement[] {
		return getElementsByClassNameIn(this, classNames);
	}

	getElementsByTagName(tagName: string): VirtualElement[] {
		return getElementsByTagNameIn(this, tagName);
	}

	querySelector(selector: string): VirtualElement | null {
		return querySelectorIn(this, selector);
	}

	querySelectorAll(selector: string): VirtualElement[] {
		return querySelectorAllIn(this, selector);
	}

	parseHTML(html: string): this {
		while (this.childNodes.length > 0) {
			this.removeChild(this.childNodes[0]);
		}
		parseHTMLDocumentInto(html, this);
		return this;
	}

	serialize(): string {
		return serializeChildren(this);
	}

	cloneNode(deep = false): VirtualDocument {
		const clone = new VirtualDocument({ url: this.url });
		if (deep) {
			clone.parseHTML(this.serialize());
		}
		return clone;
	}

	/** @internal */
	_updateIdIndex(
		el: VirtualElement,
		oldId: string | null,
		newId: string | null,
	): void {
		if (oldId) {
			const list = this.idIndex.get(oldId);
			if (list) {
				const idx = list.indexOf(el);
				if (idx >= 0) list.splice(idx, 1);
				if (list.length === 0) this.idIndex.delete(oldId);
			}
		}
		if (newId) {
			let list = this.idIndex.get(newId);
			if (!list) {
				list = [];
				this.idIndex.set(newId, list);
			}
			if (!list.includes(el)) list.push(el);
		}
	}

	/** @internal */
	_onSubtreeConnected(node: VirtualNode): void {
		if (node instanceof VirtualElement) {
			const id = node.id;
			if (id) this._updateIdIndex(node, null, id);
		}
		for (const child of node.childNodes) {
			this._onSubtreeConnected(child);
			this._emitMutation({
				kind: 'append',
				parentId: node.nodeId,
				childId: child.nodeId,
			});
		}
	}

	/** @internal */
	_onSubtreeDisconnected(node: VirtualNode): void {
		if (node instanceof VirtualElement) {
			const id = node.id;
			if (id) this._updateIdIndex(node, id, null);
		}
		for (const child of node.childNodes) {
			this._onSubtreeDisconnected(child);
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.mutationSink = null;
		this.geometryReader = null;
		for (const node of this.nodesById.values()) {
			node._clearListeners();
			if (node._observers) {
				for (const reg of node._observers.slice()) {
					reg.observer.disconnect();
				}
				node._observers = null;
			}
		}
		for (const child of this.childNodes) {
			child.parentNode = null;
			child._prevSibling = null;
			child._nextSibling = null;
		}
		this.childNodes.length = 0;
		this.idIndex.clear();
		this.nodesById.clear();
	}
}

function parseOrigin(url: string): string {
	try {
		const parsed = new URL(url);
		return parsed.origin === 'null' ? 'null' : parsed.origin;
	} catch {
		return 'null';
	}
}

function collectText(node: VirtualNode): string {
	let out = '';
	for (const child of node.childNodes) {
		if (child instanceof VirtualText) {
			out += child.data;
		} else if (child instanceof VirtualElement) {
			out += collectText(child);
		}
	}
	return out;
}

function replaceWithText(node: VirtualNode, value: string): void {
	const removed = node.childNodes.slice();
	const doc = node._getOwningDocument();
	const wasConnected = node.isConnected;

	for (const child of removed) {
		child.parentNode = null;
		child._prevSibling = null;
		child._nextSibling = null;
		if (wasConnected) {
			doc._onSubtreeDisconnected(child);
			doc._emitMutation({
				kind: 'remove',
				parentId: node.nodeId,
				childId: child.nodeId,
			});
		}
	}
	node.childNodes.length = 0;

	const textStr = String(value);
	const added: VirtualNode[] = [];
	if (textStr.length > 0) {
		const textNode = doc.createTextNode(textStr);
		textNode.parentNode = node;
		node.childNodes.push(textNode);
		added.push(textNode);
		if (wasConnected) {
			doc._emitMutation({
				kind: 'append',
				parentId: node.nodeId,
				childId: textNode.nodeId,
			});
		}
	}

	if (removed.length > 0 || added.length > 0) {
		notifyObservers(node, {
			type: 'childList',
			target: node,
			addedNodes: added,
			removedNodes: removed,
			previousSibling: null,
			nextSibling: null,
			attributeName: null,
			oldValue: null,
		});
	}
}

function querySelectorIn(
	root: VirtualNode,
	selector: string,
): VirtualElement | null {
	const parsed = parseSelectorList(selector);
	const stack: VirtualNode[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i--) {
		stack.push(root.childNodes[i]);
	}
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node instanceof VirtualElement) {
			if (matchesParsedList(node, parsed)) return node;
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				stack.push(node.childNodes[i]);
			}
		}
	}
	return null;
}

function querySelectorAllIn(
	root: VirtualNode,
	selector: string,
): VirtualElement[] {
	const parsed = parseSelectorList(selector);
	const out: VirtualElement[] = [];
	const stack: VirtualNode[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i--) {
		stack.push(root.childNodes[i]);
	}
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node instanceof VirtualElement) {
			if (matchesParsedList(node, parsed)) out.push(node);
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				stack.push(node.childNodes[i]);
			}
		}
	}
	return out;
}

function getElementsByClassNameIn(
	root: VirtualNode,
	classNames: string,
): VirtualElement[] {
	const required = classNames
		.trim()
		.split(/\s+/)
		.filter((s) => s.length > 0);
	if (required.length === 0) return [];
	const out: VirtualElement[] = [];
	const stack: VirtualNode[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i--) {
		stack.push(root.childNodes[i]);
	}
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node instanceof VirtualElement) {
			let ok = true;
			for (let i = 0; i < required.length; i++) {
				if (!node.hasClass(required[i])) {
					ok = false;
					break;
				}
			}
			if (ok) out.push(node);
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				stack.push(node.childNodes[i]);
			}
		}
	}
	return out;
}

function getElementsByTagNameIn(
	root: VirtualNode,
	tagName: string,
): VirtualElement[] {
	const wanted = tagName.toLowerCase();
	const wildcard = wanted === '*';
	const out: VirtualElement[] = [];
	const stack: VirtualNode[] = [];
	for (let i = root.childNodes.length - 1; i >= 0; i--) {
		stack.push(root.childNodes[i]);
	}
	while (stack.length > 0) {
		const node = stack.pop()!;
		if (node instanceof VirtualElement) {
			if (wildcard || node.localName === wanted) out.push(node);
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				stack.push(node.childNodes[i]);
			}
		}
	}
	return out;
}

// --- HTML parser & serializer ---

const VOID_ELEMENTS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
]);

const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
};

function decodeEntities(text: string): string {
	if (!text.includes('&')) return text;
	return text.replace(
		/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g,
		(
			full,
			hex: string | undefined,
			dec: string | undefined,
			named: string | undefined,
		) => {
			if (hex) {
				const cp = Number.parseInt(hex, 16);
				if (!Number.isFinite(cp)) return full;
				if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
					return '\uFFFD';
				}
				return String.fromCodePoint(cp);
			}
			if (dec) {
				const cp = Number.parseInt(dec, 10);
				if (!Number.isFinite(cp)) return full;
				if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
					return '\uFFFD';
				}
				return String.fromCodePoint(cp);
			}
			if (
				named &&
				Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, named)
			) {
				return NAMED_ENTITIES[named];
			}
			return full;
		},
	);
}

function escapeText(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/"/g, '&quot;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

export function serializeNode(node: VirtualNode): string {
	if (node instanceof VirtualText) {
		const parent = node.parentElement;
		if (parent && parent.localName === 'script') {
			return node.data.replace(/<\/script/gi, '<\\/script');
		}
		if (parent && parent.localName === 'style') {
			return node.data.replace(/<\/style/gi, '<\\/style');
		}
		return escapeText(node.data);
	}
	if (node instanceof VirtualComment) {
		const safe = node.data.replace(/--!?>/g, '--&gt;');
		return `<!--${safe}-->`;
	}
	if (node instanceof VirtualElement) {
		let out = `<${node.localName}`;
		for (const [k, v] of node.attributes) {
			out += ` ${k}="${escapeAttr(v)}"`;
		}
		out += '>';
		if (VOID_ELEMENTS.has(node.localName)) {
			return out;
		}
		out += serializeChildren(node);
		out += `</${node.localName}>`;
		return out;
	}
	return serializeChildren(node);
}

export function serializeChildren(node: VirtualNode): string {
	let out = '';
	for (const child of node.childNodes) {
		out += serializeNode(child);
	}
	return out;
}

export function parseHTMLFragment(
	html: string,
	doc: VirtualDocument,
): VirtualDocumentFragment {
	const fragment = doc.createDocumentFragment();
	parseHTMLInto(html, fragment, doc);
	return fragment;
}

export function parseHTMLDocument(
	html: string,
	url = 'about:blank',
): VirtualDocument {
	const doc = new VirtualDocument({ url });
	parseHTMLDocumentInto(html, doc);
	return doc;
}

function parseHTMLDocumentInto(html: string, doc: VirtualDocument): void {
	const frag = parseHTMLFragment(html, doc);
	let htmlEl: VirtualElement | null = null;
	for (const child of frag.childNodes) {
		if (child instanceof VirtualElement && child.localName === 'html') {
			htmlEl = child;
			break;
		}
	}

	if (htmlEl) {
		doc.appendChild(htmlEl);
		if (!doc.head) {
			const head = doc.createElement('head');
			htmlEl.insertBefore(head, htmlEl.firstChild);
		}
		if (!doc.body) {
			const body = doc.createElement('body');
			htmlEl.appendChild(body);
		}
		return;
	}

	htmlEl = doc.createElement('html');
	const head = doc.createElement('head');
	const body = doc.createElement('body');
	htmlEl.appendChild(head);
	htmlEl.appendChild(body);
	doc.appendChild(htmlEl);

	const headTags = new Set(['title', 'meta', 'link', 'style', 'base']);
	const moving = frag.childNodes.slice();
	for (const child of moving) {
		if (child instanceof VirtualElement && child.localName === 'head') {
			for (const hc of child.childNodes.slice()) {
				head.appendChild(hc);
			}
		} else if (child instanceof VirtualElement && child.localName === 'body') {
			for (const bc of child.childNodes.slice()) {
				body.appendChild(bc);
			}
		} else if (
			child instanceof VirtualElement &&
			headTags.has(child.localName)
		) {
			head.appendChild(child);
		} else {
			body.appendChild(child);
		}
	}
}

function parseHTMLInto(
	html: string,
	container: VirtualNode,
	doc: VirtualDocument,
): void {
	const stack: VirtualNode[] = [container];
	const len = html.length;
	let lower: string | null = null;
	let pos = 0;

	while (pos < len) {
		const current = stack[stack.length - 1];

		if (
			current instanceof VirtualElement &&
			RAW_TEXT_ELEMENTS.has(current.localName)
		) {
			const closeTag = `</${current.localName}`;
			if (lower === null) lower = html.toLowerCase();
			let endIdx = lower.indexOf(closeTag, pos);
			if (endIdx < 0) endIdx = len;
			if (endIdx > pos) {
				const raw = html.slice(pos, endIdx);
				const data =
					current.localName === 'textarea' || current.localName === 'title'
						? decodeEntities(raw)
						: raw;
				current.appendChild(doc.createTextNode(data));
			}
			if (endIdx < len) {
				const gt = html.indexOf('>', endIdx);
				pos = gt >= 0 ? gt + 1 : len;
				stack.pop();
			} else {
				pos = len;
			}
			continue;
		}

		const lt = html.indexOf('<', pos);
		if (lt < 0) {
			const text = decodeEntities(html.slice(pos));
			if (text) current.appendChild(doc.createTextNode(text));
			break;
		}

		if (lt > pos) {
			const text = decodeEntities(html.slice(pos, lt));
			if (text) current.appendChild(doc.createTextNode(text));
			pos = lt;
		}

		// Comment: <!-- ... -->
		if (html.startsWith('<!--', pos)) {
			const end = html.indexOf('-->', pos + 4);
			if (end < 0) {
				current.appendChild(doc.createComment(html.slice(pos + 4)));
				break;
			}
			current.appendChild(doc.createComment(html.slice(pos + 4, end)));
			pos = end + 3;
			continue;
		}

		// DOCTYPE or processing instruction: <! ... > / <? ... >
		if (html[pos + 1] === '!' || html[pos + 1] === '?') {
			const gt = html.indexOf('>', pos + 2);
			pos = gt >= 0 ? gt + 1 : len;
			continue;
		}

		// Closing tag: </tag>
		if (html[pos + 1] === '/') {
			const gt = html.indexOf('>', pos + 2);
			const endPos = gt >= 0 ? gt : len;
			const tagName = html
				.slice(pos + 2, endPos)
				.trim()
				.toLowerCase();
			pos = gt >= 0 ? gt + 1 : len;
			for (let i = stack.length - 1; i >= 1; i--) {
				const node = stack[i];
				if (node instanceof VirtualElement && node.localName === tagName) {
					stack.length = i;
					break;
				}
			}
			continue;
		}

		// Opening tag: <tag attr="val" ...>
		let p = pos + 1;
		while (p < len && /[A-Za-z0-9:-]/.test(html[p])) {
			p++;
		}
		if (p === pos + 1) {
			// Bare '<' in text.
			current.appendChild(doc.createTextNode('<'));
			pos++;
			continue;
		}

		const tagName = html.slice(pos + 1, p).toLowerCase();
		const el = doc.createElement(tagName);
		let selfClosing = false;

		while (p < len) {
			while (p < len && /\s/.test(html[p])) p++;
			if (p >= len) break;
			if (html[p] === '>') {
				p++;
				break;
			}
			if (html[p] === '/' && html[p + 1] === '>') {
				selfClosing = true;
				p += 2;
				break;
			}

			const nameStart = p;
			while (p < len && !/[\s=/>]/.test(html[p])) {
				p++;
			}
			const attrName = html.slice(nameStart, p).toLowerCase();
			if (!attrName) {
				p++;
				continue;
			}

			while (p < len && /\s/.test(html[p])) p++;
			let attrValue = '';
			if (html[p] === '=') {
				p++;
				while (p < len && /\s/.test(html[p])) p++;
				const q = html[p];
				if (q === '"' || q === "'") {
					p++;
					const valStart = p;
					const endQ = html.indexOf(q, p);
					if (endQ < 0) {
						attrValue = decodeEntities(html.slice(valStart));
						p = len;
					} else {
						attrValue = decodeEntities(html.slice(valStart, endQ));
						p = endQ + 1;
					}
				} else {
					const valStart = p;
					while (p < len && !/[\s>]/.test(html[p])) p++;
					attrValue = decodeEntities(html.slice(valStart, p));
				}
			}
			el.setAttribute(attrName, attrValue);
		}

		pos = p;
		current.appendChild(el);
		if (!selfClosing && !VOID_ELEMENTS.has(tagName)) {
			stack.push(el);
		}
	}
}
