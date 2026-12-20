// Collections the inject keeps windows in, asked through the natives taken
// when the bundle loads. A method of WeakMap.prototype or WeakSet.prototype
// is the page's to replace, and a collection of the inject that called the
// prototype's method called the page's function with the inject's own
// arguments and took its answer: a page whose `WeakMap.prototype.get`
// answered its argument got the real window of a frame of another site out
// of the map of stand-ins, and one whose `WeakSet.prototype.has` answered
// true had every window handed out as one it already held. These answer
// from the natives whatever the page did (the subclass's prototype is
// reached by no page).
const uncurry = Function.prototype.bind.bind(Function.prototype.call) as <
	This,
	Args extends unknown[],
	Return,
>(
	fn: (this: This, ...args: Args) => Return,
) => (target: This, ...args: Args) => Return;

const weakMapGet = uncurry(WeakMap.prototype.get);
const weakMapHas = uncurry(WeakMap.prototype.has);
const weakMapSet = uncurry(WeakMap.prototype.set);
const weakMapDelete = uncurry(WeakMap.prototype.delete);
const weakSetHas = uncurry(WeakSet.prototype.has);
const weakSetAdd = uncurry(WeakSet.prototype.add);
const weakSetDelete = uncurry(WeakSet.prototype.delete);

export class OwnWeakMap<K extends object, V> extends WeakMap<K, V> {
	get(key: K): V | undefined {
		return weakMapGet(this, key);
	}
	has(key: K): boolean {
		return weakMapHas(this, key);
	}
	set(key: K, value: V): this {
		weakMapSet(this, key, value);
		return this;
	}
	delete(key: K): boolean {
		return weakMapDelete(this, key);
	}
}

export class OwnWeakSet<T extends object> extends WeakSet<T> {
	has(value: T): boolean {
		return weakSetHas(this, value);
	}
	add(value: T): this {
		weakSetAdd(this, value);
		return this;
	}
	delete(value: T): boolean {
		return weakSetDelete(this, value);
	}
}

const NativeWeakMap = WeakMap;
const NativeWeakSet = WeakSet;
const NativeMap = Map;
const NativeSet = Set;
const mapGet = uncurry(Map.prototype.get);
const mapHas = uncurry(Map.prototype.has);
const mapSet = uncurry(Map.prototype.set);
const mapDelete = uncurry(Map.prototype.delete);
const mapClear = uncurry(Map.prototype.clear);
const mapKeys = uncurry(Map.prototype.keys);
const mapValues = uncurry(Map.prototype.values);
const mapEntries = uncurry(Map.prototype.entries);
const mapSize = uncurry<Map<unknown, unknown>, [], number>(
	Reflect.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!,
);
const setHas = uncurry(Set.prototype.has);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const setClear = uncurry(Set.prototype.clear);
const setValues = uncurry(Set.prototype.values);
const setSize = uncurry<Set<unknown>, [], number>(
	Reflect.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!,
);
// (what an empty one's iteration steps through; nothing writes to them)
const NO_ENTRIES = new NativeMap<never, never>();
const NO_VALUES = new NativeSet<never>();

// The collections below are made on their first write. Every frame makes
// about 150 of the inject's collections as its hooks install (one for the
// instances of each interface a hook keeps state for), and a page fills few
// of them: an empty WeakMap or Map is about 80 to 100 bytes of heap and one
// of these about 16, which is some 10 KB of every frame. Each is asked
// through the natives, as the classes above are; the collection itself is
// made from the constructor taken as the bundle loaded, since a page may
// have replaced the global by its first write.

export class LazyWeakMap<K extends object, V> {
	#map: WeakMap<K, V> | undefined;
	get(key: K): V | undefined {
		const map = this.#map;
		return map === undefined ? undefined : weakMapGet(map, key);
	}
	has(key: K): boolean {
		const map = this.#map;
		return map !== undefined && weakMapHas(map, key);
	}
	set(key: K, value: V): this {
		weakMapSet((this.#map ??= new NativeWeakMap()), key, value);
		return this;
	}
	delete(key: K): boolean {
		const map = this.#map;
		return map !== undefined && weakMapDelete(map, key);
	}
}

export class LazyWeakSet<T extends object> {
	#set: WeakSet<T> | undefined;
	has(value: T): boolean {
		const set = this.#set;
		return set !== undefined && weakSetHas(set, value);
	}
	add(value: T): this {
		weakSetAdd((this.#set ??= new NativeWeakSet()), value);
		return this;
	}
	delete(value: T): boolean {
		const set = this.#set;
		return set !== undefined && weakSetDelete(set, value);
	}
}

/**
 * A Map made on its first write. It is not iterable itself: its keys(),
 * values() and entries() are the native Map's iterators (an empty one's
 * when nothing was written).
 */
export class LazyMap<K, V> {
	#map: Map<K, V> | undefined;
	get size(): number {
		const map = this.#map;
		return map === undefined ? 0 : mapSize(map);
	}
	get(key: K): V | undefined {
		const map = this.#map;
		return map === undefined ? undefined : mapGet(map, key);
	}
	has(key: K): boolean {
		const map = this.#map;
		return map !== undefined && mapHas(map, key);
	}
	set(key: K, value: V): this {
		mapSet((this.#map ??= new NativeMap()), key, value);
		return this;
	}
	delete(key: K): boolean {
		const map = this.#map;
		return map !== undefined && mapDelete(map, key);
	}
	clear(): void {
		const map = this.#map;
		if (map !== undefined) mapClear(map);
	}
	keys(): MapIterator<K> {
		return mapKeys(this.#map ?? NO_ENTRIES);
	}
	values(): MapIterator<V> {
		return mapValues(this.#map ?? NO_ENTRIES);
	}
	entries(): MapIterator<[K, V]> {
		return mapEntries(this.#map ?? NO_ENTRIES);
	}
}

/** A Set made on its first write; values() iterates it (see LazyMap). */
export class LazySet<T> {
	#set: Set<T> | undefined;
	get size(): number {
		const set = this.#set;
		return set === undefined ? 0 : setSize(set);
	}
	has(value: T): boolean {
		const set = this.#set;
		return set !== undefined && setHas(set, value);
	}
	add(value: T): this {
		setAdd((this.#set ??= new NativeSet()), value);
		return this;
	}
	delete(value: T): boolean {
		const set = this.#set;
		return set !== undefined && setDelete(set, value);
	}
	clear(): void {
		const set = this.#set;
		if (set !== undefined) setClear(set);
	}
	values(): SetIterator<T> {
		return setValues(this.#set ?? NO_VALUES);
	}
}
