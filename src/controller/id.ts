import { DEFAULT_NAMES, type HelperNames } from '../helperNames';
import { storeName } from '../profile';

// A controller's id names its address under the scope (`/stomp/<id>/`), so
// two host tabs on one scope do not replace each other in the service worker.
// A host may give one; without, the controller keeps one from visit to visit
// (keptControllerId), so the tab's history entries, reloads and copied links
// keep resolving and the browser keeps the compiled code of what it loaded.

/** what an id may look like: a path segment that needs no encoding */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
function isControllerId(id: string): boolean {
	const len = id.length;
	if (len === 0 || len > 32) return false;
	for (let i = 0; i < len; i++) {
		const c = id.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 45
		)
			continue;
		return false;
	}
	return true;
}
const ID_LENGTH = 8;
const ID_BYTES = new Uint8Array(ID_LENGTH);
const ID_ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** the id the host gave, checked */
export function controllerId(id: string): string {
	if (typeof id !== 'string' || !isControllerId(id))
		throw new TypeError(
			`Stomp: a controller id is 1 to 32 characters of [A-Za-z0-9_-], not ${JSON.stringify(id)}`,
		);
	return id;
}

function mintId(): string {
	const bytes = crypto.getRandomValues(ID_BYTES);
	let id = '';
	for (let i = 0; i < bytes.length; i++)
		id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
	return id;
}

/**
 * Where the host origin's ids are kept (localStorage: the ids, oldest
 * first; sessionStorage: this tab's own, by controller), the name of the
 * Web Lock one claim at a time holds, and the prefix of each id's lock. A
 * fixed text that names neither the project nor a proxy: a host that
 * rewrites such names in what it ships, or mints its `names` per build,
 * would otherwise keep its ids under a new key with every deploy, lose them
 * each time and leave the old key behind (controller-ids suite: the built
 * controller has it verbatim).
 */
const KEY = 'kept-tab-ids';
/** at most this many ids are kept: one for each controller open at once */
const KEPT_IDS = 16;
/** how long a reloaded tab waits for its old document to let go of its id */
const RELOAD_WAIT_MS = 200;
/** how long a claim waits its turn among the origin's tabs before it settles for an id of its own */
const CLAIM_WAIT_MS = 3000;

/** this document's controllers that were given no id, so far */
let claims = 0;
/** the ids this document's controllers hold */
const HELD = new Set<string>();
/** releasers for held id locks so close() lets go without leaking HELD */
const RELEASERS = new Map<string, () => void>();

/** Release a held controller id lock (called on StompController.close()). */
export function releaseControllerId(id: string): void {
	HELD.delete(id);
	const release = RELEASERS.get(id);
	if (!release) return;
	RELEASERS.delete(id);
	release();
}

/** the valid ids of a stored list, each once; '' where an entry is not one */
function storedIds(text: string | null): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text ?? '[]');
	} catch (error) {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const seen = new Set<string>();
	const result: string[] = new Array(parsed.length);
	for (let i = 0; i < parsed.length; i++) {
		const id: unknown = parsed[i];
		if (typeof id !== 'string' || !isControllerId(id) || seen.has(id)) {
			result[i] = '';
		} else {
			seen.add(id);
			result[i] = id;
		}
	}
	return result;
}
/** the kept ids, oldest first */
const keptIds = (): string[] => {
	try {
		if (typeof localStorage === 'undefined') return [];
		return storedIds(localStorage.getItem(storeName(KEY))).filter(
			(id) => id !== '',
		);
	} catch {
		return [];
	}
};

/**
 * The id of a controller whose host gave none: one that stays the same from
 * visit to visit. The routed URL of every script a proxied page loads
 * starts with the id, and a browser keeps a script's compiled code (V8's
 * code cache) only for the same URL, so with a new id for every page a
 * returning visit compiled everything again, and the rewrite cache, whose
 * key includes the address, rewrote it first.
 *
 * The ids are kept in the host origin's localStorage, and each is held by
 * one controller at a time with a Web Lock, let go when its page goes: two
 * tabs open at once are two controllers side by side, and one id for both
 * would make the second replace the first in the service worker. A
 * controller takes the id it had before its tab reloaded (sessionStorage,
 * by its place among the document's controllers, while the id is still
 * kept), else the oldest kept one nobody holds, else a new one, which it
 * holds like the others. One claim at a time picks among the kept ids and
 * writes the list (a lock of its own), so two tabs opening together neither
 * take one id nor lose each other's. Without Web Locks or storage, where
 * they refuse (a sandboxed document, a partition that blocks storage), or
 * when a claim does not get its turn in CLAIM_WAIT_MS, the id is a new
 * random one that is not kept, as every id was before.
 *
 * The answer is the only id the controller ever has: nothing is routed,
 * registered or handed to a frame before it (the controllers hold their
 * first handshake for it), so no URL exists under an id that was only a
 * guess.
 *
 * What it costs: the id is random (no page can guess another's) and names
 * nothing but the address, and it is kept where only the host's own origin
 * reads it. But it is in every routed URL, and it lasts: a proxied page is
 * never shown a routed URL, and one that got hold of one through a hole in
 * that would have a name for this browser on this host that outlives the
 * site's cookies. So the ids are forgotten when the cookies are
 * (forgetControllerIds, on `cookies.clear()` for every site), and with the
 * host origin's own site data.
 */
/**
 * Where the host origin's farbling seed is kept (localStorage). A fixed,
 * project-neutral name, like the kept ids (KEY): a host that rewrites such
 * names per build would otherwise lose it each deploy, which only re-seeds the
 * noise, but keep it in step all the same.
 */
const SEED_KEY = 'anti-fp-seed';
const SEED_BYTES = new Uint32Array(1);

/**
 * The per-session farbling seed the anti-fingerprint surfaces mix with each
 * document's eTLD+1 (src/inject/dom/modules/Fingerprint.ts). One random 32-bit
 * value for the host origin, kept in its localStorage so a site's canvas/audio/
 * webgl noise is stable across reloads, tabs and the service worker restarting
 * (which would otherwise re-roll it and change a site's readback under it).
 * The controller sends it to the worker with the shields. It is never shown to
 * a page, only its noise is, so it is no fingerprint of its own, and it is
 * forgotten with the site data (forgetControllerIds, on `cookies.clear()`), so
 * that is when it re-seeds. Where storage refuses, a fresh random one serves
 * this page alone (stable within the page, which is enough for one document).
 */
export function fingerprintSeed(): number {
	try {
		const stored = localStorage.getItem(storeName(SEED_KEY));
		if (stored !== null) {
			const value = Number(stored);
			if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff)
				return value;
		}
	} catch (error) {
		// no storage: a fresh one below, for this page
	}
	const seed = crypto.getRandomValues(SEED_BYTES)[0] >>> 0;
	try {
		localStorage.setItem(storeName(SEED_KEY), String(seed));
	} catch (error) {
		// not kept: it still serves this page
	}
	return seed;
}

/**
 * Where the host origin's helper names are kept (localStorage), a fixed,
 * project-neutral name like the others here
 */
const NAMES_KEY = 'kept-names';
const NAME_ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$';
/** characters after the `$` of a kept access name: 64^4 names, as short as a rewritten script can afford */
const ACCESS_LENGTH = 4;
/** and of the two tags, which no rewritten script spells out */
const TAG_LENGTH = 12;
const isKeptName = (name: string): boolean => {
	const len = name.length;
	if (len < 2 || name.charCodeAt(0) !== 36) return false;
	for (let i = 1; i < len; i++) {
		const c = name.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 36
		)
			continue;
		return false;
	}
	return true;
};
const DEFAULT_NAME_VALUES = Object.values(DEFAULT_NAMES);
const EMPTY_TAKEN: readonly string[] = [];
type KeptNames = Pick<HelperNames, 'access' | 'globalProxy' | 'globalName'>;

function mintName(length: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	let name = '$';
	for (let i = 0; i < bytes.length; i++)
		name += NAME_ALPHABET[bytes[i] % NAME_ALPHABET.length];
	return name;
}

/**
 * The access API's and the stand-in tags' names of a controller whose host
 * named none (helperNames.ts): the host origin's own, minted once and kept
 * in its localStorage, so they repeat from visit to visit as the id does
 * (a rewritten script spells the access name, and the rewrite cache and
 * the browser's code cache keep it by its routed URL). Not the defaults:
 * a STomp loaded through this one (proxy-ception, docs/proxyception.md)
 * is page code here and defines its own access API on Number.prototype,
 * where this one's already is for good. With the same name its rewritten
 * scripts called this one's API, and the inner proxy's hooks saw nothing.
 * The inner one keeps its names in its origin's emulated storage, so the
 * two mint theirs apart (one chance in 16.7 million to meet). None is a
 * global of this page (`taken`) or a default. Where storage refuses, fresh
 * ones serve this page alone, as an id does then; they go with the site
 * data (forgetControllerIds).
 */
export function keptHelperNames(
	taken: Iterable<string> = EMPTY_TAKEN,
): KeptNames {
	const unusable = new Set(taken);
	for (let i = 0; i < DEFAULT_NAME_VALUES.length; i++)
		unusable.add(DEFAULT_NAME_VALUES[i]);
	const usable = (names: unknown): names is KeptNames => {
		if (!names || typeof names !== 'object') return false;
		const { access, globalProxy, globalName } = names as Record<
			string,
			unknown
		>;
		return (
			typeof access === 'string' &&
			typeof globalProxy === 'string' &&
			typeof globalName === 'string' &&
			isKeptName(access) &&
			isKeptName(globalProxy) &&
			isKeptName(globalName) &&
			!unusable.has(access) &&
			!unusable.has(globalProxy) &&
			!unusable.has(globalName) &&
			access !== globalProxy &&
			access !== globalName &&
			globalProxy !== globalName
		);
	};
	try {
		const kept: unknown = JSON.parse(
			localStorage.getItem(storeName(NAMES_KEY)) ?? 'null',
		);
		if (usable(kept))
			return {
				access: kept.access,
				globalProxy: kept.globalProxy,
				globalName: kept.globalName,
			};
	} catch (error) {
		// no storage, or a value that is not ours: new ones below
	}
	let names: KeptNames;
	do
		names = {
			access: mintName(ACCESS_LENGTH),
			globalProxy: mintName(TAG_LENGTH),
			globalName: mintName(TAG_LENGTH),
		};
	while (!usable(names));
	try {
		localStorage.setItem(storeName(NAMES_KEY), JSON.stringify(names));
	} catch (error) {
		// not kept: they still serve this page
	}
	return names;
}

export function keptControllerId(): Promise<string> {
	const place = claims++;
	return claimKeptId(place).catch(() => mintId());
}

const noop = () => {};
const IF_AVAILABLE: LockOptions = { ifAvailable: true };

function makeLockTimeout(ms: number): {
	options: LockOptions;
	cleanup: () => void;
} {
	if (
		typeof AbortSignal !== 'undefined' &&
		typeof AbortSignal.timeout === 'function'
	) {
		return {
			options: { signal: AbortSignal.timeout(ms) },
			cleanup: noop,
		};
	}
	if (typeof AbortController !== 'undefined') {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), ms);
		return {
			options: { signal: controller.signal },
			cleanup: () => clearTimeout(timer),
		};
	}
	return {
		options: IF_AVAILABLE,
		cleanup: noop,
	};
}

function raceWithTimeout<T>(
	promise: Promise<T>,
	ms: number,
	onTimeout: () => T,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(onTimeout());
		}, ms);
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

async function claimKeptId(place: number): Promise<string> {
	const locks = (globalThis.navigator as Navigator | undefined)?.locks;
	if (!locks || typeof locks.request !== 'function') return mintId();
	if (typeof localStorage === 'undefined') return mintId();
	// storage that refuses throws here: nothing can be kept, a new id
	const rawKept = localStorage.getItem(storeName(KEY));
	const kept = storedIds(rawKept).filter((id) => id !== '');
	let own: string | undefined;
	try {
		if (typeof sessionStorage !== 'undefined') {
			own = storedIds(sessionStorage.getItem(storeName(KEY)))[place];
		}
	} catch {
		own = undefined;
	}

	// this controller's own id from before a reload: the old document lets
	// go of it a moment after it is gone. Only while it is still kept:
	// forgotten ids do not come back with a tab's reload. A duplicated tab
	// has its original's ids, and waits here in vain while that one is open
	if (own && kept.includes(own) && !HELD.has(own))
		if (await hold(locks, own, RELOAD_WAIT_MS)) return remember(place, own);

	const { options, cleanup } = makeLockTimeout(CLAIM_WAIT_MS);
	let timedOut = false;
	try {
		const claimed = await raceWithTimeout(
			locks.request(storeName(KEY), options, async (lock) => {
				if (timedOut) return '';
				if (lock === null) return mintId();
				// read again: the list is only written under this lock
				const kept = keptIds();
				for (const id of kept) {
					if (timedOut) return '';
					if (!HELD.has(id) && (await hold(locks, id))) {
						if (timedOut) {
							releaseControllerId(id);
							return '';
						}
						return remember(place, id);
					}
				}
				if (timedOut) return '';
				// a new one, held like the others; one this page cannot hold
				// (locks that refuse) is not kept, and serves this page alone
				const id = mintId();
				if (!(await hold(locks, id))) return id;
				if (timedOut) {
					releaseControllerId(id);
					return '';
				}
				try {
					// the oldest dropped: the list never grows past KEPT_IDS
					const start = Math.max(0, kept.length + 1 - KEPT_IDS);
					let encoded = '[';
					let plain = true;
					for (let i = start; i <= kept.length; i++) {
						const item = i < kept.length ? kept[i] : id;
						for (let j = 0; j < item.length; j++) {
							const c = item.charCodeAt(j);
							if (
								c < 32 ||
								c === 34 ||
								c === 92 ||
								(c >= 0xd800 && c <= 0xdfff)
							) {
								plain = false;
								break;
							}
						}
						if (!plain) break;
						if (i > start) encoded += ',';
						encoded += `"${item}"`;
					}
					let encodedPayload: string;
					if (plain) {
						encodedPayload = `${encoded}]`;
					} else {
						const total = kept.length + 1;
						const len = total < KEPT_IDS ? total : KEPT_IDS;
						const skip = total - len;
						const tail = new Array<string>(len);
						let out = 0;
						for (let i = skip; i < total; i++) {
							tail[out++] = i < kept.length ? kept[i] : id;
						}
						encodedPayload = JSON.stringify(tail);
					}
					localStorage.setItem(storeName(KEY), encodedPayload);
				} catch {
					// not kept (a full store): the id still serves this page
				}
				return remember(place, id);
			}),
			CLAIM_WAIT_MS + 50,
			() => {
				timedOut = true;
				return mintId();
			},
		);
		return claimed;
	} finally {
		cleanup();
	}
}

/**
 * Hold an id's lock until the page goes. Let go on pagehide: a closed tab's
 * document can outlive it by half a minute (its workers too), and a tab
 * opened in that time would take another id. `wait`: how long to wait for a
 * holder to let go, else the id is taken only when it is free.
 */
function hold(locks: LockManager, id: string, wait = 0): Promise<boolean> {
	const gone = () =>
		new Promise<void>((release) => {
			const done = () => {
				globalThis.removeEventListener?.('pagehide', onPageHide);
				globalThis.removeEventListener?.('beforeunload', done);
				HELD.delete(id);
				if (RELEASERS.get(id) === done) RELEASERS.delete(id);
				release();
			};
			const onPageHide = (event: Event) => {
				if (!(event as PageTransitionEvent).persisted) done();
			};
			RELEASERS.set(id, done);
			globalThis.addEventListener?.('pagehide', onPageHide, { passive: true });
			globalThis.addEventListener?.('beforeunload', done, { passive: true });
		});
	return new Promise<boolean>((resolve) => {
		const timeout = wait ? makeLockTimeout(wait) : null;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			timeout?.cleanup();
			resolve(ok);
		};
		timer = wait ? setTimeout(() => finish(false), wait + 50) : null;
		try {
			locks
				.request(
					`${storeName(KEY)}:${id}`,
					timeout ? timeout.options : IF_AVAILABLE,
					(lock) => {
						if (lock === null) return finish(false);
						// timeout already fired before the lock grant arrived: release immediately
						if (settled) return;
						HELD.add(id);
						finish(true);
						return gone();
					},
				)
				.catch(() => finish(false));
		} catch {
			finish(false);
		}
	});
}

/** this tab's ids, by the place of the controller that holds each */
function remember(place: number, id: string): string {
	try {
		if (typeof sessionStorage !== 'undefined') {
			const own = storedIds(sessionStorage.getItem(storeName(KEY)));
			for (let index = own.length; index < place; index++) own[index] = '';
			own[place] = id;
			sessionStorage.setItem(
				storeName(KEY),
				JSON.stringify(own.slice(0, KEPT_IDS)),
			);
		}
	} catch {
		// not remembered: after a reload the tab takes a free one
	}
	return id;
}

/**
 * Forget the host origin's kept ids: the next page gets a new one, and so
 * does every open tab when it reloads (a controller keeps the id it holds
 * until then). Under the claims' lock, so a claim in another tab that read
 * the list before does not write it back.
 */
export async function forgetControllerIds(): Promise<void> {
	const forget = () => {
		try {
			if (typeof localStorage !== 'undefined') {
				localStorage.removeItem(storeName(KEY));
				localStorage.removeItem(storeName(SEED_KEY));
				localStorage.removeItem(storeName(NAMES_KEY));
			}
			if (typeof sessionStorage !== 'undefined') {
				sessionStorage.removeItem(storeName(KEY));
			}
		} catch {
			// no storage: nothing was kept
		}
	};
	let done = false;
	const forgetOnce = () => {
		if (done) return;
		done = true;
		forget();
	};
	const locks = (globalThis.navigator as Navigator | undefined)?.locks;
	const timeout =
		locks && typeof locks.request === 'function'
			? makeLockTimeout(CLAIM_WAIT_MS)
			: null;
	try {
		if (locks && typeof locks.request === 'function' && timeout) {
			if (
				await raceWithTimeout(
					locks.request(storeName(KEY), timeout.options, (lock) => {
						if (lock === null) return false;
						forgetOnce();
						return true;
					}),
					CLAIM_WAIT_MS + 50,
					() => {
						forgetOnce();
						return true;
					},
				)
			)
				return;
		}
	} catch {
		// no turn in time, or locks that refuse: forget all the same
	} finally {
		timeout?.cleanup();
	}
	forgetOnce();
}
