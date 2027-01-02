import { JAR_TURN_COOKIE } from '../../../encodeCookie';
import { partitionSite } from '../../../partition';
import { nativeStoreKey } from '../../../profile';
import {
	compareCookies,
	cookieMatches,
	formatCookies,
	parseCookie,
	type CookieRequestContext,
	type CookieStoreWrite,
	type FloatingCookie,
	type JarCookie,
} from '../../../server/Cookies';
import { COOKIES_CHANGED, CookiesChange } from '../../../transport/messages';
import Module from '../../Module';
import ProxyModule, { invokeGlobal } from '../../modules/Proxy';
import { routedPrefix } from '../../modules/Unroute';
import { LazyMap, LazySet } from '../../ownCollections';
import { getDomain, getPublicSuffix } from '../../rewriter';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { hold, onLeave, othersHold, StampStore } from '../stampHolders';
import SyncModule, { BEACON_QUOTA, WRITE_BUDGET } from './Sync';

const COOKIE_STAMP_NONCE = Math.random().toString(36).slice(2, 8);
let cookieStampSeq = 0;

const publicSuffix = (host: string) => getPublicSuffix(host);
const TURN_PREFIX = `${JAR_TURN_COOKIE}=`;

/**
 * the key the documents of `host`'s site bump when they change its cookies:
 * one of the proxy origin's own localStorage, in the profile
 * (src/profile.ts)
 */
const versionKeyOf = (host: string, profile: string) =>
	nativeStoreKey(`$stomp$cookies:${getDomain(host) ?? host}`, profile);

const expired = (cookie: JarCookie, now: number) =>
	cookie.expires !== undefined && cookie.expires <= now;

/**
 * `list` with a script write applied the way the jar applies it: the
 * cookie of that domain, path and name replaced (moved to the end of its
 * group unless its value is unchanged) or, for an expired one, removed
 */
function applyWrite(list: JarCookie[], cookie: JarCookie, now: number) {
	const index = list.findIndex((other) => other.id === cookie.id);
	const existing = index === -1 ? undefined : list[index];
	if (index !== -1) list.splice(index, 1);
	if (expired(cookie, now)) return;
	let created = now;
	for (const other of list) created = Math.max(created, other.created + 1);
	list.push({
		...cookie,
		created: existing?.value === cookie.value ? existing.created : created,
	});
}

/** Avoids allocating a filtered array when the server already stripped HttpOnly cookies. */
const withoutHttpOnly = <T extends { httpOnly?: boolean }>(list: T[]): T[] => {
	const len = list.length;
	for (let i = 0; i < len; i++) {
		if (list[i].httpOnly) {
			const out = list.slice(0, i);
			for (let j = i + 1; j < len; j++) {
				if (!list[j].httpOnly) out.push(list[j]);
			}
			return out;
		}
	}
	return list;
};

/**
 * The jar's cookies for a document as last read, with its writes since
 * applied; `fresh` while nothing else may have changed them (the version
 * tells of other documents' writes). Kept for every document of this bundle
 * that reads the same cookies (its URL and partition): a page and the
 * about:blank frames it writes ads into, which read one jar. An ad frame's
 * first read, and every frame's read after a change, was a synchronous round
 * trip of its own.
 */
interface View {
	known: JarCookie[] | null;
	fresh: boolean;
	version: string;
	/** JAR_TURN_COOKIE as the jar was read */
	turn: string;
	/** The last synchronous write this view applied from the worker's answer. */
	receipt: string | undefined;
	/** Cached serialized document.cookie string for this view's URL and partition. */
	cached?: string;
	/** Earliest expiry timestamp among non-expired cookies in `known` (Infinity if none). */
	nextExpiry?: number;
}
const views = new LazyMap<string, View>();
/** this realm leaves the stamps' lists (stampHolders): its views read again */
const dropViews = () => {
	for (const view of views.values()) {
		view.fresh = false;
		view.cached = undefined;
	}
};
const nativeAddListener = EventTarget.prototype.addEventListener;
// a window's parent as the browser has it (a window's own accessor answers
// for any window)
const nativeParent = Reflect.getOwnPropertyDescriptor(window, 'parent')!.get!;

/** a script write sent asynchronously that may not be in the jar yet */
interface Unsettled {
	cookie: JarCookie;
	seq: number;
}

/**
 * document.cookie is a sync round trip to the jar, so the string is cached
 * and dropped when it may have changed: the page's own write; a write by
 * another document of the site, seen synchronously through a version the
 * writer bumps in the proxy origin's own localStorage (unhooked, shared by
 * every frame and tab of the proxy origin); a response that reached this
 * page (fetch, XHR); the service worker's broadcast for Set-Cookie headers
 * it applied, which it sends before answering the response that carried
 * them.
 */
function encodeUriSafe(value: string): string {
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (!(
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 45 ||
			c === 95 ||
			c === 46
		)) {
			return encodeURIComponent(value);
		}
	}
	return value;
}

// eslint-disable-next-line no-control-regex
const JSON_UNSAFE_RE = /[\x00-\x1f"\\\ud800-\udfff]/;

function isPlainJsonString(s: string): boolean {
	const len = s.length;
	if (len >= 64) return !JSON_UNSAFE_RE.test(s);
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
			return false;
	}
	return true;
}

function jsonStringTriple(a: string, b: string, c: string | undefined): string {
	if (
		isPlainJsonString(a) &&
		isPlainJsonString(b) &&
		(c === undefined || isPlainJsonString(c))
	) {
		return c === undefined ? `["${a}","${b}",null]` : `["${a}","${b}","${c}"]`;
	}
	return JSON.stringify([a, b, c]);
}

export class CookiesModule extends Module<DocumentClient> {
	private cookieDescriptor: PropertyDescriptor;
	#defaultView?: () => Window | null;
	#lastHref = '';
	#lastPartition = '';
	#lastView?: View;
	/** what this document knows of the jar, shared with its kind (`views`) */
	get #view(): View {
		const href = this.client.url.toString();
		const partition = this.client.partition;
		if (
			this.#lastView &&
			this.#lastHref === href &&
			this.#lastPartition === partition
		)
			return this.#lastView;
		const key = `${href}\n${this.#partitionKey}`;
		let view = views.get(key);
		if (!view) {
			// where the bridge cannot answer (Config syncFrozen), the cookies
			// the shell carried, read again as soon as they are read
			const seed = this.client.syncSeed;
			views.set(
				key,
				(view = {
					known:
						seed?.key === this.client.storageKey
							? withoutHttpOnly(seed.cookies)
							: null,
					fresh: false,
					version: '',
					turn: '',
					receipt: undefined,
				}),
			);
		}
		this.#lastHref = href;
		this.#lastPartition = partition;
		this.#lastView = view;
		return view;
	}
	/** what this document knows of the jar (../syncRelay.ts), applied to in place */
	get known(): JarCookie[] | null {
		const view = this.#view;
		view.cached = undefined;
		return view.known;
	}
	#refreshing = false;
	/** where the bridge cannot answer: the jar, read asynchronously */
	#refresh() {
		if (this.#refreshing) return;
		this.#refreshing = true;
		const view = this.#view;
		const version = this.#version();
		const turn = this.#turn();
		const seq = this.#seq;
		this.jarCookies()
			.then((known) => {
				// a write since may be missing: the next read asks again
				if (seq === this.#seq) {
					view.known = known;
					view.fresh = true;
					view.version = version;
					view.turn = turn;
					view.cached = undefined;
				}
			})
			.catch(() => {})
			.finally(() => (this.#refreshing = false));
	}
	// The writes the synchronous bridge could not carry: its beacon was
	// refused, because the page's own beacons (weather.com's analytics) hold
	// the quota they share, and natively a cookie write never throws. They
	// go to the worker with fetch, numbered so it applies them in order, and
	// while any is in flight every later write follows it. Until each lands,
	// reads answer with it applied over what the jar says.
	#sender = `${COOKIE_STAMP_NONCE}${(++cookieStampSeq).toString(36)}`;
	#seq = 0;
	#inflight = new LazySet<number>();
	#unsettled = new LazyMap<string, Unsettled>();
	// the proxy origin's real localStorage, taken before the Storage module
	// hands the page its own
	#versions: Storage | null = null;
	#getItem?: Storage['getItem'];
	#setItem?: Storage['setItem'];
	#store: StampStore | null = null;
	/**
	 * called when the jar may have changed for this document: its own
	 * writes, and the worker's broadcast of any change of its site's cookies
	 * (a response's Set-Cookie, another document's write); the Cookie Store
	 * module reads the jar again and reports what changed
	 */
	readonly changeListeners = new Set<() => void>();
	/**
	 * This document's document.cookie writes in the order made, each
	 * cookie's id with the cookie as written or null for a deletion, kept
	 * once the Cookie Store module asks (recordWrites) for its change events:
	 * natively each write is an event of its own, in the order written (two
	 * deletes in one task were reported in the jar's order, from one diff)
	 */
	#writes: [string, JarCookie | null][] | null = null;
	recordWrites() {
		this.#writes ??= [];
	}
	/** the writes recorded since the last take */
	takeWrites(): [string, JarCookie | null][] {
		const writes = this.#writes ?? [];
		if (this.#writes) this.#writes = [];
		return writes;
	}
	/** a write this document's view of the jar shows (`cookie` is as stored) */
	#wrote(id: string, cookie: JarCookie | null, now: number) {
		const writes = this.#writes;
		if (!writes || writes.length >= 512) return;
		if (cookie && expired(cookie, now)) cookie = null;
		if (cookie && !cookieMatches(cookie, this.client.url.url, this.#context))
			return;
		writes.push([id, cookie]);
	}
	#changed() {
		for (const listener of this.changeListeners) listener();
	}
	constructor(client: DocumentClient) {
		super(client);

		this.cookieDescriptor = Reflect.getOwnPropertyDescriptor(
			this.client.global.Document.prototype,
			'cookie',
		)!;
		this.#defaultView = Reflect.getOwnPropertyDescriptor(
			this.client.global.Document.prototype,
			'defaultView',
		)?.get as (() => Window | null) | undefined;
		try {
			const global = this.client.global;
			const descriptor = Reflect.getOwnPropertyDescriptor(
				global,
				'localStorage',
			);
			this.#versions =
				(descriptor?.get?.call(global) as Storage | undefined) ?? null;
			this.#getItem = global.Storage.prototype.getItem;
			this.#setItem = global.Storage.prototype.setItem;
			if (this.#versions)
				this.#store = {
					storage: this.#versions,
					getItem: this.#getItem,
					setItem: this.#setItem,
					removeItem: global.Storage.prototype.removeItem,
				};
			onLeave(dropViews);
		} catch (error) {
			// no storage (an opaque origin): every read goes to the jar
		}
	}
	/**
	 * The partition of this document's Partitioned cookies: its top-level
	 * site when that is another site (src/partition.ts), else none
	 */
	get #partitionKey(): string | undefined {
		return partitionSite(this.client.partition) ?? undefined;
	}
	/**
	 * What the jar is told of this document with every call: its partition,
	 * and that it reads as another site's (a document in a partition is
	 * under a top-level page or a frame of another site, where Chrome shows
	 * script no SameSite=Lax or Strict cookie)
	 */
	get #context(): CookieRequestContext | undefined {
		const partitionKey = this.#partitionKey;
		return partitionKey === undefined
			? undefined
			: { partitionKey, site: 'cross-site' };
	}
	/** whether this document reads the jar as another site's (#context) */
	get crossSite(): boolean {
		return this.#partitionKey !== undefined;
	}
	#lastVersionHost = '';
	#lastVersionProfile = '';
	#lastVersionKey = '';
	/** the key other documents of this site bump when they write a cookie */
	get #versionKey() {
		const host = this.client.url.url.hostname;
		const profile = this.client.profile;
		if (host === this.#lastVersionHost && profile === this.#lastVersionProfile)
			return this.#lastVersionKey;
		this.#lastVersionHost = host;
		this.#lastVersionProfile = profile;
		return (this.#lastVersionKey = versionKeyOf(host, profile));
	}
	#version(): string {
		try {
			return this.#getItem?.call(this.#versions, this.#versionKey) ?? '';
		} catch (error) {
			return '';
		}
	}
	/** JAR_TURN_COOKIE in the real jar ('' where there is none) */
	#turn(): string {
		try {
			const real = String(
				Reflect.apply(
					this.cookieDescriptor.get!,
					this.client.global.document,
					[],
				),
			);
			const at = real.indexOf(TURN_PREFIX);
			if (at === -1) return '';
			const end = real.indexOf(';', at);
			return real.slice(at, end === -1 ? undefined : end);
		} catch (error) {
			return '';
		}
	}
	/** the jar changed for this site: every document of it reads fresh */
	#bump() {
		const view = this.#view;
		view.fresh = false;
		view.cached = undefined;
		this.#stamp();
	}
	/**
	 * A new version for this site; null when there is no storage for one.
	 * The version stays when no other realm holds a view of the jar
	 * (stampHolders): this document's view has the change applied or is
	 * dropped, and the realm's other views are dropped.
	 */
	#stamp(key = this.#versionKey): string | null {
		try {
			if (!this.#setItem) return null;
			if (this.#store && !othersHold(this.#store, key)) {
				// the realm's other views (documents of other URLs) read again
				const own = this.#view;
				for (const view of views.values()) if (view !== own) view.fresh = false;
				return this.#version();
			}
			const version = `${COOKIE_STAMP_NONCE}:${(++cookieStampSeq).toString(36)}`;
			this.#setItem.call(this.#versions, key, version);
			return version;
		} catch (error) {
			// no storage: this document's cache is dropped at least
			return null;
		}
	}
	/**
	 * A response this document is handing the page changed the jar for
	 * `host` (JAR_MARKER): every document of that site reads it again, as
	 * after this document's own write. The worker tells them too, but by a
	 * message of its own, which the page's could overtake: a popup's fetch
	 * set cookies, it posted to its opener, and the opener's document.cookie
	 * read without them (WPT cookies/samesite/fetch.https.html, under load)
	 */
	#jarChanged(host: string) {
		this.#stamp(versionKeyOf(host, this.client.profile));
	}
	/**
	 * Other documents read the jar again; this one keeps what it knows when
	 * that was current (it has this document's own write applied)
	 */
	#restamp() {
		const view = this.#view;
		const current = view.fresh && this.#version() === view.version;
		const version = this.#stamp();
		if (current && version !== null) view.version = version;
		else {
			view.fresh = false;
			view.cached = undefined;
		}
	}
	/**
	 * What document.cookie reads for `list` (which has this document's
	 * unsettled writes applied already): the cookies for this document's URL
	 */
	#show(list: JarCookie[], view?: View): string {
		const now = Date.now();
		const url = this.client.url.url;
		const context = this.#context;
		const shown: JarCookie[] = [];
		let nextExpiry = Infinity;
		for (let i = 0; i < list.length; i++) {
			const cookie = list[i]!;
			if (cookie.expires !== undefined) {
				if (cookie.expires <= now) continue;
				if (cookie.expires < nextExpiry) nextExpiry = cookie.expires;
			}
			if (cookieMatches(cookie, url, context)) shown.push(cookie);
		}
		if (shown.length > 1) {
			let sorted = true;
			let prevPathLen = shown[0].path.length;
			let prevCreated = shown[0].created;
			for (let i = 1; i < shown.length; i++) {
				const c = shown[i];
				const pLen = c.path.length;
				if (
					pLen > prevPathLen ||
					(pLen === prevPathLen && c.created < prevCreated)
				) {
					sorted = false;
					break;
				}
				prevPathLen = pLen;
				prevCreated = c.created;
			}
			if (!sorted) shown.sort(compareCookies);
		}
		const out = formatCookies(shown);
		if (view) {
			view.cached = out;
			view.nextExpiry = nextExpiry;
		}
		return out;
	}
	/** a write the bridge cannot carry now: applied here, sent with fetch */
	#later(value: string) {
		const client = this.client;
		const now = Date.now();
		const cookie = this.#parse(value, now);
		const seq = this.#seq++;
		this.#inflight.add(seq);
		const base = this.#inflight.values().next().value ?? seq;
		if (cookie) {
			this.#unsettled.delete(cookie.id);
			this.#unsettled.set(cookie.id, { cookie, seq });
			const view = this.#view;
			if (view.known) {
				applyWrite(view.known, cookie, now);
				view.cached = undefined;
			}
			this.#wrote(cookie.id, cookie, now);
		}
		// every other document of the site reads the jar, which waits for it
		this.#restamp();
		const settle = () => {
			this.#inflight.delete(seq);
			for (const [id, entry] of this.#unsettled.entries())
				if (entry.seq === seq) this.#unsettled.delete(id);
			// in the jar now: a document that read before the worker heard of
			// it reads again
			this.#restamp();
		};
		const url = `${routedPrefix(client)}cookies/ordered?sender=${encodeUriSafe(this.#sender)}&seq=${seq}&base=${base}`;
		client
			.routedFetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: jsonStringTriple(
					value,
					client.url.toString(),
					this.#partitionKey,
				),
			})
			.then((response) => {
				if (!response.ok)
					throw new Error(`${response.status} ${response.statusText}`);
			})
			.catch((error) => {
				console.error(`Stomp: a cookie write could not be stored: ${error}`);
			})
			.finally(settle);
	}
	/**
	 * A Cookie Store API write, in this document's order with its other
	 * writes the bridge could not carry (the same numbering), done when the
	 * jar has it. Unlike a document.cookie write it is not applied to this
	 * document's view before: natively document.cookie shows it only once
	 * the promise of the write settles.
	 */
	async store(write: CookieStoreWrite): Promise<void> {
		const client = this.client;
		const seq = this.#seq++;
		this.#inflight.add(seq);
		const base = this.#inflight.values().next().value ?? seq;
		const url = `${routedPrefix(client)}cookies/ordered?sender=${encodeUriSafe(this.#sender)}&seq=${seq}&base=${base}`;
		try {
			const response = await client.routedFetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify([
					write,
					client.url.toString(),
					this.#partitionKey,
				]),
			});
			if (!response.ok)
				throw new Error(`${response.status} ${response.statusText}`);
		} finally {
			this.#inflight.delete(seq);
			this.#bump();
			this.#changed();
		}
	}
	/**
	 * The jar's cookies for this document, as page script may see them
	 * (no HttpOnly), with its writes the jar may not have yet: asked
	 * asynchronously, for the Cookie Store API
	 */
	async jarCookies(): Promise<JarCookie[]> {
		const client = this.client;
		const response = await client.routedFetch(
			`${routedPrefix(client)}cookies/get`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body:
					typeof this.#context === 'string' &&
					isPlainJsonString(client.url.toString()) &&
					isPlainJsonString(this.#context)
						? `["${client.url.toString()}","${this.#context}"]`
						: JSON.stringify([client.url.toString(), this.#context]),
			},
		);
		if (!response.ok)
			throw new Error(`${response.status} ${response.statusText}`);
		const list = (await response.json()) as JarCookie[];
		return this.#withUnsettled(withoutHttpOnly(list));
	}
	/**
	 * A document without a browsing context (one a navigation replaced, one
	 * from createHTMLDocument, this one once the page removed its frame): its
	 * cookie is "" and a write does nothing, so the native accessor answers
	 * for it. Anything that is not a document stays an illegal invocation.
	 */
	#cookieAverse(that: unknown): boolean {
		if (!this.#defaultView) return false;
		try {
			return Reflect.apply(this.#defaultView, that, []) === null;
		} catch (error) {
			return false;
		}
	}
	/** this document's next read goes to the jar */
	invalidate() {
		const view = this.#view;
		view.fresh = false;
		view.cached = undefined;
	}
	get pageCookies() {
		const client = this.client;
		const version = this.#version();
		const view = this.#view;
		// and the real jar's turn, which an emulated service worker's write
		// moves (JAR_TURN_COOKIE)
		const turn = this.#turn();
		if (
			view.known &&
			view.fresh &&
			version === view.version &&
			turn === view.turn
		) {
			if (
				view.cached !== undefined &&
				(view.nextExpiry === Infinity || Date.now() < view.nextExpiry!)
			)
				return view.cached;
			return this.#show(view.known, view);
		}

		const syncModule = client.getModule(SyncModule)!;
		client.cookieReads++;
		// on the stamp's list before the copy is taken: a write by another
		// realm from now on stamps (none while it is off the lists: no copy)
		const keep = !this.#store || hold(this.#store, this.#versionKey);
		// the jar answers without its HttpOnly cookies (the route filters)
		const answer = syncModule.tryJsonAPI(
			BEACON_QUOTA,
			`${client.directory}cookies/get`,
			client.url.toString(),
			this.#context,
		);
		if (answer) {
			view.cached = undefined;
			view.known = this.#withUnsettled(
				withoutHttpOnly(answer.value as FloatingCookie[]),
			);
			view.fresh = keep;
			view.version = version;
			view.turn = turn;
			return this.#show(view.known, view);
		}
		// The bridge cannot ask now (the page's own beacons hold the quota),
		// and a read never throws natively: what this document knew, with its
		// own writes since, which is all the jar has unless another document
		// or a response changed it in the meantime (read again where the
		// bridge cannot answer at all)
		if (client.syncFrozen) this.#refresh();
		if (view.known) {
			if (
				view.cached !== undefined &&
				(view.nextExpiry === Infinity || Date.now() < view.nextExpiry!)
			)
				return view.cached;
			return this.#show(view.known, view);
		}
		return this.#show(this.#withUnsettled([]));
	}
	/** `list` with the writes the jar may not have yet, in the order made */
	#withUnsettled(list: JarCookie[]): JarCookie[] {
		if (!this.#unsettled.size) return list;
		const now = Date.now();
		if (this.#unsettled.size === 1) {
			const only = this.#unsettled.values().next().value!;
			applyWrite(list, only.cookie, now);
			return list;
		}
		for (const { cookie } of this.#unsettled.values())
			applyWrite(list, cookie, now);
		return list;
	}
	/** `value` as the jar applies a script write, or null when it ignores it */
	#parse(value: string, now: number): JarCookie | null {
		return parseCookie(value, this.client.url.url, publicSuffix, {
			source: 'script',
			now,
			partitionKey: this.#partitionKey,
		});
	}
	set pageCookies(value: string) {
		const client = this.client;
		const syncModule = client.getModule(SyncModule)!;

		// a script-set cookie can neither create nor replace an HttpOnly one
		const answer =
			!this.#inflight.size &&
			syncModule.tryJsonAPI(
				WRITE_BUDGET,
				`${client.directory}cookies/set`,
				value,
				client.url.toString(),
				'script',
				this.#partitionKey,
				'receipt',
			);
		if (answer) {
			// the jar answers with what the write did (the cookie as stored, a
			// deletion, nothing when refused), applied to what this document
			// knows while that is current: an ad library reads document.cookie
			// right after writing it, and every such read was a round trip of
			// its own. Other documents of the site read the jar again (the new
			// version)
			// Older workers return the outcomes alone, with no receipt.
			const written = Array.isArray(answer.value) ? null : answer.value;
			const outcomes = (written ? written.outcomes : answer.value) as
				[string, JarCookie | null][] | null;
			const view = this.#view;
			if (this.#writes) {
				const now = Date.now();
				if (Array.isArray(outcomes))
					for (let i = 0; i < outcomes.length; i++) {
						const o = outcomes[i];
						this.#wrote(o[0], o[1], now);
					}
				else {
					const cookie = this.#parse(value, now);
					if (cookie) this.#wrote(cookie.id, cookie, now);
				}
			}
			if (
				Array.isArray(outcomes) &&
				view.known &&
				view.fresh &&
				this.#version() === view.version
			) {
				if (outcomes.length) {
					view.cached = undefined;
					for (let j = 0; j < outcomes.length; j++) {
						const o = outcomes[j];
						const id = o[0];
						const stored = o[1];
						for (let i = view.known.length - 1; i >= 0; i--) {
							if (view.known[i]!.id === id) view.known.splice(i, 1);
						}
						if (stored) view.known.push(stored);
					}
					this.#restamp();
				}
				view.receipt = written?.receipt;
			} else {
				// kept for a read the bridge cannot make later
				const now = Date.now();
				const cookie = view.known && this.#parse(value, now);
				if (cookie) {
					applyWrite(view.known!, cookie, now);
					view.cached = undefined;
				}
				this.#bump();
			}
			this.#changed();
			return;
		}
		this.#later(value);
		this.#changed();
	}
	apply() {
		const client = this.client;
		const global = client.global;
		const proxyModule = client.getModule(ProxyModule)!;

		client.responseListeners.add((jarHosts) => {
			this.invalidate();
			for (const host of jarHosts) this.#jarChanged(host);
		});
		// A popup the browser opened for a page of this bundle's runs the
		// bundle too, and its view outlives its window: a document that hears
		// of a change drops only its own view, so the next popup of its URL
		// read this one's copy of the jar (WPT's window-open.https.html). The
		// view reads again when the window goes. (The bundle's own window
		// drops every view when it goes, stampHolders; an about:blank frame
		// shares its view with the document that made it, which hears.)
		if (
			(global as unknown) !== globalThis &&
			(Reflect.apply(nativeParent, global, []) as unknown) === global
		) {
			const gone = () => {
				const view = this.#view;
				view.fresh = false;
				view.cached = undefined;
			};
			// document.open() drops every listener on the window
			const listen = () => {
				try {
					Reflect.apply(nativeAddListener, global, ['pagehide', gone, true]);
				} catch (error) {
					// the window is gone already
				}
			};
			listen();
			addDocumentOpenListener(global, listen);
		}
		// Set-Cookie the worker applied for a document of this site
		client.onServiceWorkerMessage((data) => {
			const change = (data as Record<string, CookiesChange> | null)?.[
				COOKIES_CHANGED
			];
			if (!change) return;
			const { hostname } = client.url.url;
			if (
				change.domain === '' ||
				hostname === change.domain ||
				(hostname.length > change.domain.length &&
					hostname.charCodeAt(hostname.length - change.domain.length - 1) ===
						46 &&
					hostname.endsWith(change.domain))
			) {
				// this document reads the jar again; the stamp stays: every
				// other document the change is for hears the worker too, and
				// a stamp written by each one that heard it was a write of
				// the proxy origin's storage, an event in every document of
				// the origin (apnews.com: 4,800 writes in 36 s, 170,000
				// events)
				// The writing document hears the worker too, after applying the
				// outcome. Only that exact write leaves this view fresh.
				const view = this.#view;
				if (!view.receipt || change.receipt !== view.receipt) {
					view.fresh = false;
					view.cached = undefined;
				}
				this.#changed();
			}
		});

		Reflect.defineProperty(global.Document.prototype, 'cookie', {
			configurable: true,
			enumerable: true,
			get: proxyModule.wrapFunction(
				this.cookieDescriptor.get!,
				(target, that) => {
					if (this.#cookieAverse(that)) return Reflect.apply(target, that, []);
					invokeGlobal(that, global.document);
					if (client.cookieAverse) return '';
					return this.pageCookies;
				},
			),
			set: proxyModule.wrapFunction(
				this.cookieDescriptor.set!,
				(target, that, args) => {
					if (this.#cookieAverse(that)) return;
					invokeGlobal(that, global.document);
					if (client.cookieAverse) return;
					this.pageCookies = String(args[0]);
				},
			),
		});
	}
}
