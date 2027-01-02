import { RUNTIME_GLOBAL } from '../../../extensions/types';
import { attributeMarker } from '../../../helperNames';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { unrouteCSS } from '../../modules/Unroute';
import { LazySet, LazyWeakMap, LazyWeakSet } from '../../ownCollections';
import type DocumentClient from '../Client';
import { HTML_NAMESPACE } from '../namespaces';

/**
 * The DOM hooks keep the value the page wrote for a routed attribute in a
 * marker attribute (`s_o:href` next to the routed `href`), and one page write
 * becomes several native ones: the property's own reflection, the routed
 * value, the marker, the property applied again. A MutationObserver would
 * see every one of them, the marker names and the routed values in
 * `oldValue`; frameworks and analytics read both. The page's observers get
 * the records the browser would have given it instead:
 *
 * - every native write made while one page write runs (a hooked
 *   setAttribute, removeAttribute, property setter and the like) is taken
 *   off the observers' queues as it happens, and the records for the
 *   attribute the page wrote become one, whose `oldValue` is the value the
 *   page saw before (the marker's previous value when there was one);
 * - the hooks' own writes the page never made (an inserted node's
 *   attributes routed on insertion) produce no record;
 * - marker records never show, and any other attribute record reports the
 *   page's value as `oldValue`.
 *
 * Everything else (childList, characterData, attributes the hooks never
 * touch) is the browser's record, in the browser's order. A callback left
 * with no record is not called.
 */
let marker = 's_o:';
let cachedHiddenSuffix = '';
let cachedHiddenAllowTrue = '';
let cachedHiddenAllowFalse = '';
function refreshMarker() {
	cachedHiddenSuffix = `;${marker}hidden`;
	let clean = '';
	for (let i = 0; i < marker.length; i++) {
		const c = marker.charCodeAt(i);
		if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
			clean += marker[i];
		} else if (c >= 65 && c <= 90) {
			clean += String.fromCharCode(c + 32);
		}
	}
	const host = `https://${clean}-allow.invalid`;
	cachedHiddenAllowTrue = `focus-without-user-activation * ${host}`;
	cachedHiddenAllowFalse = `focus-without-user-activation ${host}`;
}
refreshMarker();
/** the prefix of this controller's marker attributes (useMarker) */
export const markerPrefix = () => marker;
/**
 * The marker prefix of the controller whose access API is `access`
 * (attributeMarker), taken before any hook: a STomp loaded through this one
 * (proxy-ception, docs/proxyception.md) hooks the same elements, and with
 * one prefix its markers were this one's, so each read the other's original
 * of an attribute as its own.
 */
export function useMarker(access: string) {
	marker = attributeMarker(access);
	refreshMarker();
}

const isMarker = (name: string | null): name is string =>
	name !== null && name.startsWith(markerPrefix());
/**
 * The end of an <object>'s type the hooks wrote that the page has none of
 * (DOMAttributes hold): Chrome goes by the MIME type before it (it drops a
 * type's parameters), the page reads no type (DOMHooks isHidden)
 */
export const hiddenSuffix = () => cachedHiddenSuffix;
/**
 * The allow of a frame the page gave none (DOMAttributes frameAllow): it
 * names focus-without-user-activation, `granted` for everyone, else for an
 * origin no document has, the one that marks it as the hooks' (a name of
 * this marker's that no host has; Chrome warns of neither, measured on 158)
 */
export const hiddenAllow = (granted: boolean) =>
	granted ? cachedHiddenAllowTrue : cachedHiddenAllowFalse;
/** whether `value` is one the page did not write: a hidden type, or allow */
export const isHiddenValue = (value: string | null): boolean =>
	!!value &&
	(value.endsWith(cachedHiddenSuffix) ||
		value === cachedHiddenAllowTrue ||
		value === cachedHiddenAllowFalse);

// native accessors, taken when the bundle is evaluated, before any hook:
// interface checks are not realm checks, so they serve every realm the
// bundle hooks (an about:blank child runs its creator's bundle)
const nativeGetAttribute = Element.prototype.getAttribute;
const nativeParentNode = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'parentNode',
)!.get!;
const nativeOwnerDocument = Reflect.getOwnPropertyDescriptor(
	Node.prototype,
	'ownerDocument',
)!.get!;
const nativeNamespaceURI = Reflect.getOwnPropertyDescriptor(
	Element.prototype,
	'namespaceURI',
)!.get!;
const nativeContentType = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'contentType',
)!.get!;
const recordGetter = (key: keyof MutationRecord) =>
	Reflect.getOwnPropertyDescriptor(MutationRecord.prototype, key)!
		.get! as () => unknown;
const nativeRecord = {
	type: recordGetter('type'),
	target: recordGetter('target'),
	addedNodes: recordGetter('addedNodes'),
	removedNodes: recordGetter('removedNodes'),
	attributeName: recordGetter('attributeName'),
	oldValue: recordGetter('oldValue'),
};


const recordType = (record: MutationRecord): string =>
	Reflect.apply(nativeRecord.type, record, []) as string;
const recordTarget = (record: MutationRecord): Node =>
	Reflect.apply(nativeRecord.target, record, []) as Node;
const recordName = (record: MutationRecord): string | null =>
	Reflect.apply(nativeRecord.attributeName, record, []) as string | null;
const recordOldValue = (record: MutationRecord): string | null =>
	Reflect.apply(nativeRecord.oldValue, record, []) as string | null;

const attributeOf = (element: Node, name: string): string | null => {
	try {
		return Reflect.apply(nativeGetAttribute, element, [name]);
	} catch (error) {
		return null;
	}
};

interface Registration {
	subtree: boolean;
	oldValue: boolean;
}

interface ObserverState {
	callback: Function;
	/** the native takeRecords of the observer's realm */
	take: () => MutationRecord[];
	/** records ready for the page, oldest first */
	queue: MutationRecord[];
	registrations: WeakMap<Node, Registration>;
	/** whether any registration asked for old values (a transient one's) */
	anyOldValue: boolean;
	ref: WeakRef<MutationObserver>;
	/** the page's value of an attribute that carries no marker */
	readback: (name: string, value: string) => string;
	/** restores an obfuscated attribute name for MutationRecord.attributeName */
	deobfName?: (name: string) => string;
	/** runs `callback` in the browser's mutation observer microtask */
	schedule: (callback: () => void) => void;
	/** runs `callback` in a microtask queued now */
	later: (callback: () => void) => void;
	/** where the observer stands among the others, oldest first (`inOrder`) */
	created: number;
}

const states = new LazyWeakMap<MutationObserver, ObserverState>();
/** how many observers were made (ObserverState.created) */
let made = 0;
/**
 * `entries` in the order the browser notifies observers: the order they were
 * made in, whichever observed first (the sets here keep that one)
 */
function inOrder<T>(entries: [MutationObserver, T][]): [MutationObserver, T][] {
	if (entries.length > 1) {
		let sorted = true;
		let prev = states.get(entries[0][0])!.created;
		for (let i = 1; i < entries.length; i++) {
			const cur = states.get(entries[i][0])!.created;
			if (cur < prev) {
				sorted = false;
				break;
			}
			prev = cur;
		}
		if (!sorted) {
			entries.sort(([a], [b]) => states.get(a)!.created - states.get(b)!.created);
		}
	}
	return entries;
}
/** observers with a registration that sees attributes */
const live = new LazySet<WeakRef<MutationObserver>>();
/**
 * Observers with a registration of any kind (hiddenMutation). A collected
 * observer's entry goes when the set is next walked, or when it has doubled
 * (observers that are made, used and dropped without a disconnect).
 */
const observing = new LazySet<WeakRef<MutationObserver>>();
let observingSweep = 64;
function observes(ref: WeakRef<MutationObserver>) {
	observing.add(ref);
	if (observing.size < observingSweep) return;
	for (const entry of observing.values())
		if (!entry.deref()) observing.delete(entry);
	observingSweep = Math.max(64, observing.size * 2);
}
/** records already shaped for the page (an inner write's result) */
const settled = new LazyWeakSet<object>();

interface Write {
	target: Element;
	/** the attribute the page wrote, as records name it; null: hooks only */
	name: string | null;
	/** the names whose marker stands for `name` */
	markerQualified: string | null;
	markerLocal: string | null;
	/** the attributes the hooks wrote that the page did not (unseenWrite; every one when it wrote none) */
	written: Set<string> | null;
	records: Map<MutationObserver, MutationRecord[]>;
}
const hasMarkerName = (write: Write, base: string): boolean =>
	write.markerQualified !== null &&
	(base === write.markerQualified || base === write.markerLocal);
const writes: Write[] = [];

/** a record that reads as the page's: another name or old value */
function reshape(
	record: MutationRecord,
	name: string | null,
	oldValue: string | null,
): MutationRecord {
	if (recordName(record) === name && recordOldValue(record) === oldValue)
		return record;
	const shaped = new Proxy(record, {
		get: (target, key) => {
			if (key === 'attributeName') return name;
			if (key === 'oldValue') return oldValue;
			return Reflect.get(target, key, target);
		},
	});
	settled.add(shaped);
	return shaped;
}

/** whether the page's registrations covering `target` asked for old values */
function wantsOldValue(state: ObserverState, target: Node): boolean {
	if (!state.anyOldValue) return false;
	let found = false;
	let node: Node | null = target;
	let own = true;
	while (node) {
		const registration = state.registrations.get(node);
		if (registration && (own || registration.subtree)) {
			if (registration.oldValue) return true;
			found = true;
		}
		node = Reflect.apply(nativeParentNode, node, []);
		own = false;
	}
	// a node removed from an observed subtree keeps a transient registration
	// until the next delivery: the observer's own setting stands for it
	return found ? false : state.anyOldValue;
}

/**
 * The page's value of attribute `name` on `target` before records[index]:
 * the marker's value then (the old value of the next marker record, or the
 * marker now) when it had one, the native old value otherwise.
 */
function pageOldValue(
	state: ObserverState,
	records: MutationRecord[],
	index: number,
	hasMarker = true,
): string | null {
	const record = records[index];
	const target = recordTarget(record);
	const name = recordName(record)!;
	const marker = markerPrefix() + name;
	let markerValue: string | null | undefined;
	if (hasMarker) {
		for (let i = index + 1; i < records.length; i++) {
			const next = records[i];
			if (
				!settled.has(next) &&
				recordType(next) === 'attributes' &&
				recordTarget(next) === target &&
				recordName(next) === marker
			) {
				markerValue = recordOldValue(next);
				break;
			}
		}
	}
	if (markerValue === undefined) markerValue = attributeOf(target, marker);
	if (markerValue !== null) return markerValue;
	const old = recordOldValue(record);
	return old === null || isHiddenValue(old) ? null : state.readback(name, old);
}

/** records the page did not shape itself: markers out, old values its own */
function shapeLoose(
	state: ObserverState,
	records: MutationRecord[],
): MutationRecord[] {
	if (!records.length) return records;
	let out: MutationRecord[] | null = null;
	let hasMarker: boolean | undefined;
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (settled.has(record) || recordType(record) !== 'attributes') {
			if (out) out.push(record);
			continue;
		}
		const name = recordName(record);
		if (isMarker(name)) {
			out ??= records.slice(0, i);
			continue;
		}
		const displayName = name && state.deobfName ? state.deobfName(name) : name;
		let oldVal: string | null = null;
		if (wantsOldValue(state, recordTarget(record))) {
			if (hasMarker === undefined) {
				hasMarker = false;
				for (let j = i + 1; j < records.length; j++) {
					const next = records[j];
					if (
						!settled.has(next) &&
						recordType(next) === 'attributes' &&
						isMarker(recordName(next))
					) {
						hasMarker = true;
						break;
					}
				}
			}
			oldVal = pageOldValue(state, records, i, hasMarker);
		}
		const shaped = reshape(record, displayName, oldVal);
		if (shaped !== record) {
			out ??= records.slice(0, i);
			out.push(shaped);
		} else if (out) {
			out.push(record);
		}
	}
	return out ?? records;
}

/** the records of one page write (or one hook write) as the browser's */
function shapeWrite(
	state: ObserverState,
	write: Write,
	records: MutationRecord[],
): MutationRecord[] {
	const { target, name } = write;
	// the attributes whose marker was written: a hook routed them again
	let rerouted: Map<Node, Set<string>> | null = null;
	let firstMarker: MutationRecord | null = null;
	let firstOwn: MutationRecord | null = null;
	for (const record of records) {
		if (settled.has(record) || recordType(record) !== 'attributes') continue;
		const attribute = recordName(record)!;
		const node = recordTarget(record);
		if (isMarker(attribute)) {
			const base = attribute.slice(markerPrefix().length);
			rerouted ??= new Map();
			let set = rerouted.get(node);
			if (!set) {
				set = new Set();
				rerouted.set(node, set);
			}
			set.add(base);
			if (node === target && hasMarkerName(write, base)) firstMarker ??= record;
		} else if (node === target && attribute === name) firstOwn ??= record;
	}

	// the value the page saw before its write: the marker's then, when the
	// attribute had one, the attribute's own otherwise
	const pageBefore = (): string | null => {
		let marker: string | null = null;
		if (firstMarker) marker = recordOldValue(firstMarker);
		else if (write.markerQualified !== null) {
			const prefix = markerPrefix();
			marker = attributeOf(target, prefix + write.markerQualified);
			if (marker === null && write.markerLocal !== write.markerQualified) {
				marker = attributeOf(target, prefix + write.markerLocal!);
			}
		}
		if (marker !== null) return marker;
		const native = firstOwn
			? recordOldValue(firstOwn)
			: attributeOf(target, name!);
		return native === null || isHiddenValue(native)
			? null
			: state.readback(name!, native);
	};

	const out: MutationRecord[] = [];
	let emitted = false;
	const hasMarker = rerouted !== null;
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (settled.has(record) || recordType(record) !== 'attributes') {
			out.push(record);
			continue;
		}
		const attribute = recordName(record)!;
		const node = recordTarget(record);
		const own =
			name !== null &&
			node === target &&
			(attribute === name ||
				(isMarker(attribute) &&
					hasMarkerName(write, attribute.slice(markerPrefix().length))));
		if (own) {
			// one record for the page's write, where its first native one was
			if (!emitted)
				out.push(
					reshape(
						record,
						state.deobfName ? state.deobfName(name) : name,
						wantsOldValue(state, target) ? pageBefore() : null,
					),
				);
			emitted = true;
			continue;
		}
		if (isMarker(attribute)) continue;
		// the hooks' own writes: what they routed, or recomputed
		if (node === target && write.written?.has(attribute)) continue;
		if (rerouted?.get(node)?.has(attribute)) continue;
		out.push(
			reshape(
				record,
				state.deobfName ? state.deobfName(attribute) : attribute,
				wantsOldValue(state, node)
					? pageOldValue(state, records, i, hasMarker)
					: null,
			),
		);
	}
	return out;
}

/**
 * Records `enqueue` gives the page's observers are handed over from a
 * microtask that notifies every observer that waits, the oldest first, as
 * the browser's mutation observer microtask does. When the browser's is
 * queued for the page already (records were on an observer's queue before
 * the hooks took them: it was queued when they were made, ahead of any
 * promise the page queued since), they go in that one (state.schedule);
 * otherwise in one queued now (state.later), as the browser queues it for
 * a record made now. (The inject's own observers of the document keep the
 * browser's queued far more often than the page's records would: that
 * alone does not tell.)
 */
function enqueue(
	observer: MutationObserver,
	records: MutationRecord[],
	queued = false,
) {
	if (!records.length) return;
	const state = states.get(observer)!;
	for (const record of records) {
		settled.add(record);
		state.queue.push(record);
	}
	waiting.add(observer);
	if (notifying) return;
	notifying = true;
	const notify = () => {
		notifying = false;
		takeQueued();
		if (waiting.size === 1) {
			const only = waiting.values().next().value!;
			waiting.clear();
			deliver(only);
			return;
		}
		const rawDue: [MutationObserver, null][] = new Array(waiting.size);
		let dueIdx = 0;
		for (const waits of waiting.values()) {
			rawDue[dueIdx++] = [waits, null];
		}
		const due = inOrder(rawDue);
		waiting.clear();
		for (const [waits] of due) deliver(waits);
	};
	if (takeQueued() || queued) state.schedule(notify);
	else state.later(notify);
}
/**
 * The records still on the browser's queues of the page's observers, taken
 * to be handed over with the rest: whether there were any
 */
function takeQueued(): boolean {
	let any = false;
	for (const ref of observing.values()) {
		const observer = ref.deref();
		const state = observer && states.get(observer);
		if (!state) continue;
		const records = visible(Reflect.apply(state.take, observer, []));
		if (!records.length) continue;
		for (const record of shapeLoose(state, records)) {
			settled.add(record);
			state.queue.push(record);
		}
		waiting.add(observer);
		any = true;
	}
	return any;
}
/** the observers `enqueue` gave records to, until the microtask that notifies them */
const waiting = new LazySet<MutationObserver>();
let notifying = false;

function deliver(observer: MutationObserver) {
	const state = states.get(observer);
	if (!state || !state.queue.length) return;
	const records = state.queue;
	state.queue = [];
	Reflect.apply(state.callback, observer, [records, observer]);
}

/** the hooks' own move being run (hiddenMove): `node` out of `target` and back in */
let moved: { target: Node; node: Node } | null = null;
/** `records` without the ones of the hooks' own move being run */
function visible(records: MutationRecord[]): MutationRecord[] {
	const move = moved;
	if (!move || !records.length) return records;
	let out: MutationRecord[] | null = null;
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (
			recordType(record) === 'childList' &&
			recordTarget(record) === move.target
		) {
			const added = Reflect.apply(
				nativeRecord.addedNodes,
				record,
				[],
			) as NodeList;
			const removed = Reflect.apply(
				nativeRecord.removedNodes,
				record,
				[],
			) as NodeList;
			if (
				added.length + removed.length === 1 &&
				(added[0] ?? removed[0]) === move.node
			) {
				out ??= records.slice(0, i);
				continue;
			}
		}
		if (out) out.push(record);
	}
	return out ?? records;
}

/** take every observer's pending records into the write being run */
function drain(observers = live) {
	const write = writes[writes.length - 1];
	const loose: [MutationObserver, MutationRecord[]][] = [];
	for (const ref of observers.values()) {
		const observer = ref.deref();
		if (!observer) {
			observers.delete(ref);
			continue;
		}
		const state = states.get(observer)!;
		const records = visible(Reflect.apply(state.take, observer, []));
		if (!records.length) continue;
		if (write) {
			let list = write.records.get(observer);
			if (!list) {
				list = [];
				write.records.set(observer, list);
			}
			for (const record of records) list.push(record);
		} else loose.push([observer, shapeLoose(state, records)]);
	}
	for (const [observer, records] of inOrder(loose))
		enqueue(observer, records, true);
}

function run<T>(write: Write, callback: () => T): T {
	drain();
	writes.push(write);
	try {
		return callback();
	} finally {
		drain();
		writes.pop();
		const outer = writes[writes.length - 1];
		if (write.records.size === 1) {
			const entry = write.records.entries().next().value!;
			const observer = entry[0];
			const shaped = shapeWrite(states.get(observer)!, write, entry[1]);
			for (let i = 0; i < shaped.length; i++) settled.add(shaped[i]);
			if (outer) {
				let list = outer.records.get(observer);
				if (!list) {
					list = [];
					outer.records.set(observer, list);
				}
				for (let i = 0; i < shaped.length; i++) list.push(shaped[i]);
			} else enqueue(observer, shaped);
		} else if (write.records.size) {
			const ordered = inOrder([...write.records]);
			for (let i = 0; i < ordered.length; i++) {
				const entry = ordered[i];
				const observer = entry[0];
				const shaped = shapeWrite(states.get(observer)!, write, entry[1]);
				for (let j = 0; j < shaped.length; j++) settled.add(shaped[j]);
				if (outer) {
					let list = outer.records.get(observer);
					if (!list) {
						list = [];
						outer.records.set(observer, list);
					}
					for (let j = 0; j < shaped.length; j++) list.push(shaped[j]);
				} else enqueue(observer, shaped);
			}
		}
	}
}

/**
 * The name an attribute call with `name` acts on: an HTML element of an HTML
 * document lowercases it (`setAttribute('HREF')` writes `href`), anything
 * else keeps it as given.
 */
export function attributeName(element: unknown, name: string): string {
	// Fast-path: 99.9% of HTML attribute names are already lowercase, so
	// skip 3 native DOM getter calls (namespaceURI, ownerDocument, contentType).
	let hasUpper = false;
	for (let i = 0; i < name.length; i++) {
		const c = name.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			hasUpper = true;
			break;
		}
	}
	if (!hasUpper) return name;
	try {
		if (
			Reflect.apply(nativeNamespaceURI, element, []) === HTML_NAMESPACE &&
			Reflect.apply(
				nativeContentType,
				Reflect.apply(nativeOwnerDocument, element, []),
				[],
			) === 'text/html'
		)
			return name.toLowerCase();
	} catch (error) {
		// not an element: the call throws on its own
	}
	return name;
}

/**
 * Run a page's write of attribute `name` on `element` (a qualified name;
 * records carry its local name). The page's observers see one record for it.
 */
export function pageWrite<T>(
	element: Element,
	name: string,
	callback: () => T,
): T {
	if (!live.size) return callback();
	const qualified = attributeName(element, String(name));
	const local = qualified.slice(qualified.indexOf(':') + 1);
	return run(
		{
			target: element,
			name: local,
			markerQualified: qualified,
			markerLocal: local,
			written: null,
			records: new Map(),
		},
		callback,
	);
}

/**
 * An attribute the hooks write on `element` while the page's write of
 * another runs (an object's held data and type, DOMAttributes hold): the
 * page wrote none of it, so its observers see none.
 */
export function unseenWrite(element: Element, name: string) {
	const write = writes[writes.length - 1];
	if (write?.target === element) (write.written ??= new Set()).add(name);
}

/**
 * Run the hooks' own writes on `element` (the attributes `names` lists)
 * outside any page write: the page made none, so its observers see none.
 */
export function hookWrite<T>(
	element: Element,
	names: () => Iterable<string>,
	callback: () => T,
): T {
	if (!live.size || writes.length) return callback();
	const prefix = markerPrefix();
	const written = new Set<string>();
	for (const name of names()) {
		written.add(name);
		if (!name.startsWith(prefix)) {
			const colon = name.indexOf(':');
			if (colon !== -1) written.add(name.slice(colon + 1));
		}
	}
	return run(
		{
			target: element,
			name: null,
			markerQualified: null,
			markerLocal: null,
			// a prefixed attribute's records (xlink:href) carry its local name
			written,
			records: new Map(),
		},
		callback,
	);
}

/**
 * Run mutations that are the hooks' own and stand for no page write (a
 * script's text rewritten where it stands and put back in its place, so the
 * browser prepares the script): no observer hears of them, whatever it
 * observes. What each observer had pending is the page's and goes to its
 * queue first, in order.
 */
export function hiddenMutation<T>(callback: () => T): T {
	// (inside another, the outer one drops the records of both)
	if (!observing.size || hiding) return callback();
	drain(observing);
	hiding = true;
	try {
		return callback();
	} finally {
		hiding = false;
		for (const ref of observing.values()) {
			const observer = ref.deref();
			if (observer) Reflect.apply(states.get(observer)!.take, observer, []);
		}
	}
}
let hiding = false;

/**
 * Run the hooks' own move of `node` out of `target` and back in, which may
 * run page code (a script's text node put back where it is runs the
 * script): the two records of the move reach no observer, and whatever else
 * is recorded meanwhile is the page's.
 */
export function hiddenMove<T>(target: Node, node: Node, callback: () => T): T {
	if (!observing.size) return callback();
	drain(observing);
	const outer = moved;
	moved = { target, node };
	try {
		return callback();
	} finally {
		drain(observing);
		moved = outer;
	}
}

/** the attribute a reflecting property writes */
export const propertyAttribute = (property: string): string => {
	switch (property) {
		case 'httpEquiv':
			return 'http-equiv';
		case 'htmlFor':
			return 'for';
		case 'className':
			return 'class';
		case 'href':
		case 'src':
		case 'action':
		case 'srcset':
		case 'poster':
		case 'data':
		case 'cite':
		case 'ping':
		case 'srcdoc':
		case 'integrity':
		case 'target':
			return property;
		case 'formAction':
			return 'formaction';
		case 'imageSrcset':
			return 'imagesrcset';
		default:
			return property.toLowerCase();
	}
};

export default class MutationObserverModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const global = client.global;
		// the extensions' runtime, when the shell loaded one, makes its
		// isolated worlds' frames out of the page's observers' hearing
		(global as any)[RUNTIME_GLOBAL]?.hidden?.(hiddenMutation);
		const NativeObserver = global.MutationObserver;
		if (typeof NativeObserver !== 'function') return;
		const proxyModule = client.getModule(ProxyModule)!;
		const prototype = NativeObserver.prototype;
		const nativeObserve = prototype.observe;
		const nativeDisconnect = prototype.disconnect;
		const nativeTakeRecords = prototype.takeRecords;
		// The browser's mutation observer microtask, reached for records the
		// hooks took off an observer's queue when it is queued for them
		// already (enqueue): a write to a detached text node that an
		// observer of the inject's watches joins it, where a microtask of
		// the inject's own would come after any promise the page queued
		// since. Made before any of the page's observers, it is notified
		// first.
		const carried: (() => void)[] = [];
		const carrierNode = new global.Text('');
		const queueMicrotask = global.queueMicrotask.bind(global);
		const setData = Reflect.getOwnPropertyDescriptor(
			global.CharacterData.prototype,
			'data',
		)!.set!;
		let flip = false;
		Reflect.apply(
			nativeObserve,
			Reflect.construct(NativeObserver, [
				() => {
					for (const callback of carried.splice(0)) callback();
				},
			]),
			[carrierNode, { characterData: true }],
		);
		const schedule = (callback: () => void) => {
			carried.push(callback);
			flip = !flip;
			Reflect.apply(setData, carrierNode, [flip ? '.' : '']);
		};
		const readback = (name: string, value: string) => {
			let out = name === 'style' ? unrouteCSS(client, value) : value;
			if (client.deobfuscateAttr) {
				const logical = client.deobfuscateAttrName
					? client.deobfuscateAttrName(name)
					: name;
				out = client.deobfuscateAttr(logical, out);
			}
			return out;
		};
		const deobfName = (name: string) =>
			client.deobfuscateAttrName ? client.deobfuscateAttrName(name) : name;

		global.MutationObserver = proxyModule.wrapFunction(
			NativeObserver,
			(target, that, args, newTarget) => {
				// not a constructor call, or not a callback: the browser's error
				if (!newTarget || typeof args[0] !== 'function')
					return newTarget
						? Reflect.construct(target, args, newTarget)
						: Reflect.apply(target, that, args);
				const callback = args[0] as Function;
				const observer: MutationObserver = Reflect.construct(
					target,
					[
						function (
							this: MutationObserver,
							records: MutationRecord[],
							self: MutationObserver,
						) {
							const state = states.get(self);
							if (!state) return;
							const shaped = shapeLoose(state, visible(records));
							if (!shaped.length) return;
							if (!state.queue.length) {
								Reflect.apply(state.callback, self, [shaped, self]);
								return;
							}
							for (let i = 0; i < shaped.length; i++)
								state.queue.push(shaped[i]);
							deliver(self);
						},
						...args.slice(1),
					],
					newTarget,
				);
				states.set(observer, {
					callback,
					take: nativeTakeRecords,
					queue: [],
					registrations: new WeakMap(),
					anyOldValue: false,
					ref: new WeakRef(observer),
					readback,
					deobfName,
					schedule,
					later: queueMicrotask,
					created: made++,
				});
				return observer;
			},
			true,
		);
		// the prefixed name is the same constructor
		const prefixed = Reflect.getOwnPropertyDescriptor(
			global,
			'WebKitMutationObserver',
		);
		if (prefixed?.value === NativeObserver)
			Reflect.defineProperty(global, 'WebKitMutationObserver', {
				...prefixed,
				value: global.MutationObserver,
			});

		prototype.observe = proxyModule.wrapFunction(
			nativeObserve,
			(target, that, args) => {
				const state = states.get(that);
				const options = args[1];
				if (!state || typeof options !== 'object' || options === null)
					return Reflect.apply(target, that, args);
				// read once, in the browser's order; a filter also takes the
				// markers of the names it lists, so the page's values are known
				const copy: Record<string, unknown> = {};
				for (const key of [
					'attributeFilter',
					'attributeOldValue',
					'attributes',
					'characterData',
					'characterDataOldValue',
					'childList',
					'subtree',
				]) {
					const value = (options as Record<string, unknown>)[key];
					if (value !== undefined) copy[key] = value;
				}
				const attributes =
					copy.attributes !== undefined
						? !!copy.attributes
						: copy.attributeOldValue !== undefined ||
							copy.attributeFilter !== undefined;
				const filter = copy.attributeFilter as Iterable<unknown> | undefined;
				if (
					attributes &&
					typeof filter === 'object' &&
					filter !== null &&
					typeof filter[Symbol.iterator] === 'function'
				) {
					const prefix = markerPrefix();
					const obfFn = client.obfuscateAttrName;
					let expanded: string[];
					if (Array.isArray(filter)) {
						const n = filter.length;
						expanded = new Array(n * 2);
						for (let i = 0; i < n; i++) {
							const raw = filter[i];
							const name = typeof raw === 'string' ? raw : String(raw);
							expanded[i] = name;
							expanded[n + i] = prefix + name;
						}
						if (obfFn) {
							for (let i = 0; i < n; i++) {
								const name = expanded[i];
								const obf = obfFn(name);
								if (obf !== name) expanded.push(obf);
							}
						}
					} else {
						expanded = [];
						for (const raw of filter) {
							expanded.push(String(raw));
						}
						const n = expanded.length;
						expanded.length = n * 2;
						for (let i = 0; i < n; i++) {
							expanded[n + i] = prefix + expanded[i];
						}
						if (obfFn) {
							for (let i = 0; i < n; i++) {
								const name = expanded[i];
								const obf = obfFn(name);
								if (obf !== name) expanded.push(obf);
							}
						}
					}
					copy.attributeFilter = expanded;
				}
				const result = Reflect.apply(target, that, [args[0], copy]);
				observes(state.ref);
				if (attributes) {
					const oldValue = !!copy.attributeOldValue;
					state.registrations.set(args[0], {
						subtree: !!copy.subtree,
						oldValue,
					});
					if (oldValue) state.anyOldValue = true;
					live.add(state.ref);
				} else state.registrations.delete(args[0]);
				return result;
			},
		);

		prototype.disconnect = proxyModule.wrapFunction(
			nativeDisconnect,
			(target, that, args) => {
				const result = Reflect.apply(target, that, args);
				const state = states.get(that);
				if (state) {
					state.queue = [];
					state.registrations = new WeakMap();
					state.anyOldValue = false;
					live.delete(state.ref);
					observing.delete(state.ref);
					for (const write of writes) write.records.delete(that);
				}
				return result;
			},
		);

		prototype.takeRecords = proxyModule.wrapFunction(
			nativeTakeRecords,
			(target, that, args) => {
				const records = Reflect.apply(target, that, args);
				const state = states.get(that);
				if (!state) return records;
				const taken = state.queue;
				state.queue = [];
				for (const record of shapeLoose(state, visible(records)))
					taken.push(record);
				return taken;
			},
		);
	}
}
