// The slots of the site pool (ControllerInit.sitePool): a small fixed list of
// origins the host serves the proxy on (the same host name on other ports
// needs no name of its own), each a renderer process of its own to the
// browser. A proxied site (its registrable domain, as the window membrane
// and the cookie jar key it) is shown from one slot, and keeps it: what a
// page stores in the browser's own stores (IndexedDB, Cache Storage, the
// origin private file system) is the slot origin's, so a site that moved
// would leave its data behind.

import type { IDBPDatabase } from 'idb';
import { storeName } from '../profile';
import { openStoreDB } from '../storeDB';

/** what a host gives for the site pool */
export interface SitePoolInit {
	/**
	 * The slots: origins that serve `directory` as the host page's origin
	 * does, none of them the host page's own, all of its site (another port
	 * of its host: nothing is partitioned between them and the cookies the
	 * server sees are shared). A site keeps the slot it was given while
	 * that origin is in the list, in any order and whatever else the list
	 * gains or loses; a site whose slot is taken out is given another, and
	 * what it stored stays in the one taken out.
	 */
	origins: string[];
	/**
	 * Whether the hub starts spare agents while its page is idle (the slot
	 * the next new site would get, docs/site-pool.md "Spares"); default
	 * true. With `false` a slot's agent, and with it the registration of
	 * its service worker, starts only when the first site is shown from it:
	 * a slot no site uses costs nothing (dialing's content slots,
	 * docs/content-slots.md).
	 */
	warm?: boolean;
}

/**
 * Where the host origin keeps which site has which slot: an IndexedDB
 * database of its own, under a fixed text that names neither the project
 * nor a proxy, as the kept ids' key (src/controller/id.ts). `sites` holds,
 * by site, the slot origins it was given, newest first (one, unless the
 * list changed under it); `slots`, by slot origin, how many sites were
 * given that slot.
 */
const DATABASE = 'kept-site-slots';
const SITES = 'sites';
const COUNTS = 'slots';
const STORES = [SITES, COUNTS];
const ignore = () => {};
const returnNull = () => null;
const WS_RE = /\s+/;
/**
 * where an earlier build kept the assignments (the host origin's
 * localStorage: per pool, at most four, site to index), read into the
 * database once and removed
 */
const LEGACY_KEY = 'kept-site-slots';
/** where the host origin keeps the slot that took a navigation last, in any tab (SiteSlots.last) */
const LAST_KEY = 'last-site-slot';

/** the pool's origins, checked: http(s) origins, each once, none the page's own */
export function poolOrigins(init: SitePoolInit, own: string): string[] {
	const origins: string[] = [];
	for (const given of init?.origins ?? []) {
		const url = new URL(given);
		if (url.protocol !== 'http:' && url.protocol !== 'https:')
			throw new TypeError(
				`Stomp: a site pool origin is an http(s) origin, not ${given}`,
			);
		if (url.origin === own)
			throw new TypeError(
				'Stomp: the host page origin cannot be a slot of its own site pool',
			);
		if (!origins.includes(url.origin)) origins.push(url.origin);
	}
	if (!origins.length)
		throw new TypeError('Stomp: a site pool needs at least one origin');
	return origins;
}

/** a kept record's slot origins (`sites`) */
const slotList = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((origin): origin is string => typeof origin === 'string')
		: [];
/** a kept count (`slots`) */
const counted = (value: unknown): number =>
	Number.isInteger(value) && (value as number) > 0 ? (value as number) : 0;

/**
 * Which slot shows which site. An assignment is kept for good, in the host
 * origin's IndexedDB, so every tab of the host agrees and a later visit
 * finds the site's data where it left it: by slot origin, never dropped,
 * so a changed list keeps every site whose slot it still has, and a site
 * is one record, read by its key, however many there are. A site seen
 * for the first time gets a slot no site has yet; when there is none, the
 * slot that was used longest ago in this page, never the one the
 * navigation comes from when there is another: a frame of another site is
 * then in another process than the document that embeds it, and with more
 * sites than slots the ones that share a process are the ones farthest
 * apart in time. What this page read or gave stays its answer while it
 * lives (an assignment moves only when a list has lost its slot).
 */
export class SiteSlots {
	readonly origins: string[];
	#originIndex = new Map<string, number>();
	#storage: Storage | null;
	/** the kept assignments, null where the page has no IndexedDB */
	#db: Promise<IDBPDatabase | null>;
	/** when each slot last took a navigation in this page */
	#used: Uint32Array;
	/** what this page read or gave, by site (all there is without a database) */
	#sites = new Map<string, number>();
	/** the sites being read or given now: a page and its frame ask once */
	#asked = new Map<string, Promise<number>>();
	#clock = 0;
	#lastIndex = -1;
	constructor(
		origins: string[],
		storage: Storage | null = keptStorage(),
		db: Promise<IDBPDatabase | null> = keptDatabase(storage),
	) {
		this.origins = origins;
		for (let i = 0; i < origins.length; i++)
			if (!this.#originIndex.has(origins[i]))
				this.#originIndex.set(origins[i], i);
		this.#storage = storage;
		this.#db = db.catch(returnNull);
		this.#used = new Uint32Array(origins.length);
	}
	/** the first of a site's kept slots that is one of this pool's, -1 when none is */
	#own(kept: string[]): number {
		for (const origin of kept) {
			const index = this.#originIndex.get(origin);
			if (index !== undefined) return index;
		}
		return -1;
	}
	/** how many sites each slot has, as far as this page knows (without a database) */
	#counts(): Uint32Array {
		const count = new Uint32Array(this.origins.length);
		for (const taken of this.#sites.values()) count[taken]++;
		return count;
	}
	/**
	 * The kept slot of `site`, or one given it now and kept, in one
	 * transaction (two tabs that see a new site at once give it one slot);
	 * -1 when it has none and every slot is dead
	 */
	async #keep(
		db: IDBPDatabase,
		site: string,
		from?: string,
		dead?: Set<string>,
	): Promise<number> {
		const tx = db.transaction(STORES, 'readwrite');
		tx.done.catch(ignore);
		const sites = tx.objectStore(SITES);
		const counts = tx.objectStore(COUNTS);
		const kept = slotList(await sites.get(site));
		let index = this.#own(kept);
		if (index === -1) {
			const count = await Promise.all(
				this.origins.map(async (origin) => counted(await counts.get(origin))),
			);
			index = this.#pick(count, from, dead);
			if (index !== -1) {
				const origin = this.origins[index];
				// the slots it had stay listed after it: the list of another
				// tab, or of a later visit, may still have one
				const kl = kept.length;
				const next = new Array<string>(kl + 1);
				next[0] = origin;
				for (let i = 0; i < kl; i++) next[i + 1] = kept[i];
				sites.put(next, site).catch(ignore);
				counts.put(count[index] + 1, origin).catch(ignore);
			}
		}
		await tx.done;
		return index;
	}
	/** the slot `site` gets (originOf), kept where the page can */
	async #give(
		site: string,
		from?: string,
		dead?: Set<string>,
	): Promise<number> {
		let index: number | undefined;
		const db = await this.#db;
		if (db)
			try {
				index = await this.#keep(db, site, from, dead);
			} catch (error) {
				// the database refused (no room, or closed for a newer
				// version): this page's own view stands
			}
		index ??= this.#pick(this.#counts(), from, dead);
		if (index === -1) throw new Error('no slot of the site pool answers');
		this.#sites.set(site, index);
		return index;
	}
	/** the slot of `site` when it has one */
	async known(site: string): Promise<string | null> {
		let index = this.#sites.get(site);
		if (index === undefined) {
			const db = await this.#db;
			try {
				index = db ? this.#own(slotList(await db.get(SITES, site))) : -1;
			} catch (error) {
				index = -1;
			}
			if (index === -1) return null;
			this.#sites.set(site, index);
		}
		return this.origins[index];
	}
	/**
	 * The slot `site` is shown from, given one now when it has none. `from`
	 * is the slot of the document the navigation comes from, when it comes
	 * from one; a slot in `dead` (one that did not answer from this network)
	 * is given to no new site. Rejects when every slot is dead.
	 */
	async originOf(
		site: string,
		from?: string,
		dead?: Set<string>,
	): Promise<string> {
		let index = this.#sites.get(site);
		if (index === undefined) {
			let asked = this.#asked.get(site);
			if (!asked) {
				const pending = this.#give(site, from, dead).finally(() => {
					if (this.#asked.get(site) === pending) this.#asked.delete(site);
				});
				asked = pending;
				this.#asked.set(site, pending);
			}
			index = await asked;
		}
		this.#used[index] = ++this.#clock;
		this.#lastIndex = index;
		const origin = this.origins[index];
		try {
			if (this.#storage) {
				const lastKey = storeName(LAST_KEY);
				if (this.#storage.getItem(lastKey) !== origin)
					this.#storage.setItem(lastKey, origin);
			}
		} catch (error) {
			// no room: the next page warms the next new site's slot instead
		}
		return origin;
	}
	/**
	 * The slot that took a navigation last, in any tab of the host and any
	 * visit, when it is one of this pool's and not dead: the slot of the
	 * site a page is likely to show again
	 */
	last(dead?: Set<string>): string | null {
		let origin: string | null = null;
		try {
			origin = this.#storage?.getItem(storeName(LAST_KEY)) ?? null;
		} catch (error) {
			// storage is blocked for this page
		}
		return origin && this.#originIndex.has(origin) && !dead?.has(origin)
			? origin
			: null;
	}
	/** whether a navigation of this page was shown from `origin` */
	usedHere(origin: string): boolean {
		const index = this.#originIndex.get(origin);
		return index !== undefined && this.#used[index] > 0;
	}
	/**
	 * The slot the next site seen for the first time would get, assigning
	 * nothing: from the slot used last in this page (a frame or a link of
	 * the page shown last), or from none before any was used. Null when
	 * every slot is dead.
	 */
	async next(dead?: Set<string>): Promise<string | null> {
		const last =
			this.#lastIndex >= 0 ? this.origins[this.#lastIndex] : undefined;
		let count: number[] | null = null;
		const db = await this.#db;
		if (db)
			try {
				const tx = db.transaction(COUNTS);
				tx.done.catch(ignore);
				const counts = tx.objectStore(COUNTS);
				count = await Promise.all(
					this.origins.map(async (origin) => counted(await counts.get(origin))),
				);
			} catch (error) {
				// the database refused: this page's own view
			}
		const index = this.#pick(count ?? this.#counts(), last, dead);
		return index === -1 ? null : this.origins[index];
	}
	/** the slot a new site gets (see originOf) given each slot's sites, -1 when every slot is dead */
	#pick(
		count: number[] | Uint32Array,
		from?: string,
		dead?: Set<string>,
	): number {
		const avoid =
			this.origins.length > 1 && from
				? (this.#originIndex.get(from) ?? -1)
				: -1;
		let best = -1;
		let alive = this.origins.length;
		if (dead?.size)
			for (let i = 0; i < this.origins.length; i++)
				if (dead.has(this.origins[i])) alive--;
		if (!alive) return -1;
		for (let i = 0; i < this.origins.length; i++) {
			if (dead?.has(this.origins[i])) continue;
			// the slot the navigation comes from, unless it is the only one
			if (i === avoid && alive > 1) continue;
			if (
				best === -1 ||
				// an empty slot first, then the one used longest ago, then
				// the one with the fewest sites
				Number(count[i] > 0) < Number(count[best] > 0) ||
				(count[i] > 0 === count[best] > 0 &&
					(this.#used[i] < this.#used[best] ||
						(this.#used[i] === this.#used[best] && count[i] < count[best])))
			)
				best = i;
		}
		return best;
	}
}

function keptStorage(): Storage | null {
	try {
		return globalThis.localStorage ?? null;
	} catch (error) {
		// storage is blocked for this page
		return null;
	}
}

/**
 * The host origin's kept assignments, with what an earlier build kept in
 * its localStorage read in; null where the page has no IndexedDB (every
 * assignment is then this page's own)
 */
export async function keptDatabase(
	storage: Storage | null,
): Promise<IDBPDatabase | null> {
	let db: IDBPDatabase | undefined;
	try {
		db = await openStoreDB(DATABASE, 1, {
			upgrade(db) {
				db.createObjectStore(SITES);
				db.createObjectStore(COUNTS);
			},
			// a later build's version: this page lets go, and keeps its own
			// view from then on
			blocking() {
				db?.close();
			},
		});
	} catch (error) {
		// storage is blocked for this page
		return null;
	}
	await keepLegacy(db, storage);
	return db;
}

/**
 * The assignments an earlier build kept in the host origin's localStorage
 * (`kept-site-slots`: the last four pools, oldest first, each site to an
 * index into its origins), read into the database: a site keeps every
 * slot it had in any of them, newest first, after those the database has
 * for it (which are newer). Then the text is removed; a page of an earlier
 * build that writes it again is read in by the next page.
 */
async function keepLegacy(db: IDBPDatabase, storage: Storage | null) {
	let raw: string | null = null;
	try {
		raw = storage?.getItem(storeName(LEGACY_KEY)) ?? null;
	} catch (error) {
		// storage is blocked for this page
	}
	if (raw === null) return;
	const given = new Map<string, string[]>();
	try {
		const pools: unknown = JSON.parse(raw);
		for (const pool of Array.isArray(pools) ? pools : []) {
			if (
				typeof pool !== 'object' ||
				pool === null ||
				!Array.isArray(pool.origins) ||
				typeof pool.sites !== 'object' ||
				pool.sites === null
			)
				continue;
			const poolSites = pool.sites as Record<string, unknown>;
			for (const site in poolSites) {
				if (!Object.prototype.hasOwnProperty.call(poolSites, site)) continue;
				const index = poolSites[site];
				const origin = Number.isInteger(index)
					? pool.origins[index as number]
					: undefined;
				if (typeof origin !== 'string') continue;
				const had = given.get(site);
				if (!had) {
					given.set(site, [origin]);
				} else {
					const prevIdx = had.indexOf(origin);
					if (prevIdx === 0) continue;
					if (prevIdx > 0) had.splice(prevIdx, 1);
					had.unshift(origin);
				}
			}
		}
	} catch (error) {
		// not ours, or cut short: nothing to read in
	}
	try {
		const tx = db.transaction(STORES, 'readwrite');
		tx.done.catch(ignore);
		const sites = tx.objectStore(SITES);
		const counts = tx.objectStore(COUNTS);
		const added = new Map<string, number>();
		// the first page of this build has nothing to merge with (a put
		// without a get: 100,000 sites read in in about half the time)
		const empty = (await sites.count()) === 0;
		await Promise.all(
			[...given].map(async ([site, origins]) => {
				const had = empty ? [] : slotList(await sites.get(site));
				const hl = had.length;
				let merged: string[] | null = null;
				if (!hl) {
					if (!origins.length) return;
					merged = origins;
				} else {
					for (let i = 0; i < origins.length; i++) {
						const origin = origins[i];
						if (!had.includes(origin)) {
							if (!merged) merged = had.slice();
							merged.push(origin);
						}
					}
					if (!merged) return;
				}
				sites.put(merged, site).catch(ignore);
				for (let i = hl; i < merged.length; i++) {
					const origin = merged[i];
					added.set(origin, (added.get(origin) ?? 0) + 1);
				}
			}),
		);
		await Promise.all(
			[...added].map(async ([origin, more]) =>
				counts.put(counted(await counts.get(origin)) + more, origin),
			),
		);
		await tx.done;
		storage?.removeItem(storeName(LEGACY_KEY));
	} catch (error) {
		// the database refused: the text stays for the next page
	}
}

/**
 * A host frame's `allow` for a frame that shows the slots' documents: as
 * the host wrote it (`given`), with every slot added where the host let a
 * frame of its own origin have the feature (`'src'`, the default, `'self'`
 * or the host's origin), and each feature the host page itself has that
 * the attribute does not name delegated to the slots. Without a pool the
 * proxied top is of the host page's origin and has those by inheritance;
 * a slot is another origin to the browser, which gives it none of the
 * features whose default allowlist is `self` (the camera, geolocation,
 * WebAuthn's create and get, speaker selection) unless the frame's
 * container policy names it.
 */
export function slotAllow(
	given: string | null,
	slots: string[],
	own: string,
	features: string[],
): string {
	let named: Set<string> | null = null;
	const entries: string[] = [];
	if (given) {
		named = new Set<string>();
		const lowerOwn = own.toLowerCase();
		const slotsLen = slots.length;
		let normalizedSlots: string[] | null = null;
		const givenLen = given.length;
		let dStart = 0;
		while (dStart <= givenLen) {
			const semi = given.indexOf(';', dStart);
			const dEnd = semi === -1 ? givenLen : semi;
			let i = dStart;
			let j = dEnd;
			while (i < j && given.charCodeAt(i) <= 32) i++;
			while (j > i && given.charCodeAt(j - 1) <= 32) j--;
			if (i < j) {
				let featEnd = i;
				let hasNonAscii = false;
				while (featEnd < j) {
					const c = given.charCodeAt(featEnd);
					if (c >= 128) {
						hasNonAscii = true;
						break;
					}
					if (c <= 32) break;
					featEnd++;
				}
				let feature: string;
				let base: string;
				let firstNorm = '';
				let normalized: Set<string> | null = null;
				let ownToo = false;
				let hasStar = false;
				if (hasNonAscii) {
					const parts = given.slice(i, j).split(WS_RE);
					feature = parts[0];
					if (!feature) {
						if (semi === -1) break;
						dStart = semi + 1;
						continue;
					}
					named.add(feature.toLowerCase());
					if (parts.length <= 1) {
						base = `${feature} 'src'`;
						firstNorm = "'src'";
						ownToo = true;
					} else {
						base = feature;
						for (let k = 1; k < parts.length; k++) {
							const src = parts[k];
							base += ` ${src}`;
							const norm = (
								src.endsWith('/') ? src.slice(0, -1) : src
							).toLowerCase();
							if (norm === "'src'" || norm === "'self'" || norm === lowerOwn)
								ownToo = true;
							else if (norm === '*') hasStar = true;
							if (k === 1) firstNorm = norm;
							else {
								if (normalized === null) {
									normalized = new Set<string>();
									normalized.add(firstNorm);
								}
								normalized.add(norm);
							}
						}
					}
				} else {
					feature = given.slice(i, featEnd);
					named.add(feature.toLowerCase());
					if (featEnd >= j) {
						base = `${feature} 'src'`;
						firstNorm = "'src'";
						ownToo = true;
					} else {
						base = feature;
						let pos = featEnd;
						let count = 0;
						while (pos < j) {
							while (pos < j && given.charCodeAt(pos) <= 32) pos++;
							if (pos >= j) break;
							const tokStart = pos;
							while (pos < j) {
								const c = given.charCodeAt(pos);
								if (c >= 128) {
									hasNonAscii = true;
									break;
								}
								if (c <= 32) break;
								pos++;
							}
							if (hasNonAscii) break;
							const src = given.slice(tokStart, pos);
							base += ` ${src}`;
							const norm = (
								src.charCodeAt(src.length - 1) === 47 ? src.slice(0, -1) : src
							).toLowerCase();
							if (norm === "'src'" || norm === "'self'" || norm === lowerOwn)
								ownToo = true;
							else if (norm === '*') hasStar = true;
							if (count === 0) firstNorm = norm;
							else {
								if (normalized === null) {
									normalized = new Set<string>();
									normalized.add(firstNorm);
								}
								normalized.add(norm);
							}
							count++;
						}
						if (hasNonAscii) {
							const parts = given.slice(i, j).split(WS_RE);
							base = feature;
							firstNorm = '';
							normalized = null;
							ownToo = false;
							hasStar = false;
							for (let k = 1; k < parts.length; k++) {
								const src = parts[k];
								base += ` ${src}`;
								const norm = (
									src.endsWith('/') ? src.slice(0, -1) : src
								).toLowerCase();
								if (norm === "'src'" || norm === "'self'" || norm === lowerOwn)
									ownToo = true;
								else if (norm === '*') hasStar = true;
								if (k === 1) firstNorm = norm;
								else {
									if (normalized === null) {
										normalized = new Set<string>();
										normalized.add(firstNorm);
									}
									normalized.add(norm);
								}
							}
						}
					}
				}
				if (!ownToo || hasStar || slotsLen === 0) {
					entries.push(base);
				} else {
					if (normalizedSlots === null) {
						normalizedSlots = new Array<string>(slotsLen);
						for (let k = 0; k < slotsLen; k++) {
							const slot = slots[k];
							normalizedSlots[k] = (
								slot.endsWith('/') ? slot.slice(0, -1) : slot
							).toLowerCase();
						}
					}
					let out = base;
					for (let k = 0; k < slotsLen; k++) {
						const ns = normalizedSlots[k];
						if (normalized ? !normalized.has(ns) : ns !== firstNorm) {
							out += ` ${slots[k]}`;
						}
					}
					entries.push(out);
				}
			}
			if (semi === -1) break;
			dStart = semi + 1;
		}
	}
	// 'self' as well: a document of the frame may be of this page's origin
	// after all (a slot that does not answer, Fallbacks in docs/site-pool.md),
	// which the attribute's absence let have them
	let defaultSuffix = " 'self'";
	for (let i = 0; i < slots.length; i++) defaultSuffix += ' ' + slots[i];
	for (const feature of features)
		if (!named || !(named.has(feature) || named.has(feature.toLowerCase())))
			entries.push(feature + defaultSuffix);
	let out = entries.length ? entries[0] : '';
	for (let i = 1; i < entries.length; i++) out += '; ' + entries[i];
	return out;
}
