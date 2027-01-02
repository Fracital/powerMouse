// One extension context in this document (a content script world, an
// extension page, a background): its chrome.* events, the callback-or-
// promise shape of its methods with runtime.lastError, its calls to the
// worker (`extapi`) and its bus to the extension's other contexts and the
// controller's hub. Ported from STicks (context.ts, events.ts, realm.ts),
// where every context lived in the host page; here each is in its own
// document and they meet on a BroadcastChannel.
import { EXTENSION_BUS_PREFIX } from '../../transport/messages';
import { canonicalHttpSpan, fastCanonicalOrigin } from '../../urlShape';
import { displayExtensionURL } from '../origin';
import {
	EXTENSION_API_ROUTE,
	type ContextKind,
	type ShippedExtension,
} from '../types';
import type { ErrorConsole } from './errors';
import { listen, natives } from './natives';

export const NO_RECEIVER =
	'Could not establish connection. Receiving end does not exist.';

const ANNOUNCES_RE = /^runtime\.on(Message|Connect|UserScript)/;
const EMPTY_ARGS: unknown[] = [];
const EMPTY_METHOD_OPTS: { voidResult?: boolean } = {};
const JSON_HEADERS = { 'content-type': 'application/json' };

const URL_FILTER_REGEX_CACHE_MAX = 256;
const URL_FILTER_REGEX_CACHE_EVICT_BATCH = Math.max(
	1,
	URL_FILTER_REGEX_CACHE_MAX >> 3,
);
const urlFilterRegexCache = new Map<string, RegExp | null>();

function regexMatches(pattern: string, target: string): boolean {
	let re = urlFilterRegexCache.get(pattern);
	if (re === undefined) {
		try {
			re = new RegExp(pattern);
		} catch (error) {
			re = null;
		}
		if (urlFilterRegexCache.size >= URL_FILTER_REGEX_CACHE_MAX) {
			let removed = 0;
			for (const oldest of urlFilterRegexCache.keys()) {
				urlFilterRegexCache.delete(oldest);
				if (++removed >= URL_FILTER_REGEX_CACHE_EVICT_BATCH) break;
			}
		}
		urlFilterRegexCache.set(pattern, re);
	}
	return re !== null && re.test(target);
}

/** an error chrome.* reports through runtime.lastError or a rejected promise */
export class ApiError extends Error {}

export const messageOf = (error: unknown) =>
	error && typeof error === 'object' && 'message' in error
		? String((error as Error).message)
		: String(error);

const clonePlain = (
	value: unknown,
	depth: number,
	seen: Set<object> | null = null,
): unknown => {
	if (value === null || value === undefined) return value;
	const t = typeof value;
	if (t === 'boolean' || t === 'string') return value;
	if (t === 'number')
		return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
	if (t === 'bigint') return NOT_PLAIN;
	if (t !== 'object') return undefined;
	if (depth >= 16 || 'toJSON' in (value as object)) return NOT_PLAIN;
	if (seen?.has(value as object)) return NOT_PLAIN;
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype) return NOT_PLAIN;
		const nextSeen = seen ?? new Set<object>();
		nextSeen.add(value);
		try {
			const out = new Array(value.length);
			for (let i = 0; i < value.length; i++) {
				const desc = Object.getOwnPropertyDescriptor(value, i);
				if (!desc) {
					out[i] = null;
					continue;
				}
				if (desc.get || desc.set) return NOT_PLAIN;
				const c = clonePlain(desc.value, depth + 1, nextSeen);
				if (c === NOT_PLAIN) return NOT_PLAIN;
				out[i] = c === undefined ? null : c;
			}
			return out;
		} finally {
			nextSeen.delete(value);
		}
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return NOT_PLAIN;
	const nextSeen = seen ?? new Set<object>();
	nextSeen.add(value as object);
	try {
		const rec = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		const keys = Object.keys(rec);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			const desc = Object.getOwnPropertyDescriptor(rec, k);
			if (!desc || desc.get || desc.set) return NOT_PLAIN;
			const c = clonePlain(desc.value, depth + 1, nextSeen);
			if (c === NOT_PLAIN) return NOT_PLAIN;
			if (c !== undefined) {
				if (k === '__proto__') {
					Object.defineProperty(out, k, {
						value: c,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				} else {
					out[k] = c;
				}
			}
		}
		return out;
	} finally {
		nextSeen.delete(value as object);
	}
};
const NOT_PLAIN = Symbol('not-plain');

/** a copy, as Chrome serializes messages and storage */
export const copy = <T>(value: T): T => {
	const fast = clonePlain(value, 0);
	if (fast !== NOT_PLAIN) return fast as T;
	return natives.JSON.parse(natives.JSON.stringify(value) ?? 'null') as T;
};

/**
 * Whether a URL passes an event's filters (events.UrlFilter, as
 * webNavigation's listeners give them): any one filter, all of its
 * conditions; no filters, every URL
 */
export function urlFiltersMatch(filters: unknown, href: string): boolean {
	if (!Array.isArray(filters) || !filters.length) return true;
	let host: string;
	let whole: string;
	let path: string;
	let query: string;
	let port: number;
	let scheme: string | null = null;
	let url: URL | null = null;
	let originBase: string | null = null;

	const span = canonicalHttpSpan(href);
	let fastOk = false;
	let hostStart = 0;
	let end = 0;
	let qIdx = -1;
	let hashIdx = -1;
	if (span) {
		hostStart = (span / 0x100000) | 0;
		end = span & 0xfffff;
		const len = href.length;
		if (end < len && href.charCodeAt(end) === 47) {
			fastOk = true;
			for (let j = end; j < len; j++) {
				const c = href.charCodeAt(j);
				if (c === 35) {
					hashIdx = j;
					break;
				}
				if (c === 63) {
					if (qIdx < 0) qIdx = j;
					continue;
				}
				if (
					c <= 32 ||
					c >= 127 ||
					c === 34 ||
					c === 37 ||
					c === 39 ||
					c === 60 ||
					c === 62 ||
					c === 92 ||
					c === 96 ||
					c === 123 ||
					c === 125
				) {
					fastOk = false;
					break;
				}
				if (qIdx < 0 && c === 46 && href.charCodeAt(j - 1) === 47) {
					const next = j + 1 < len ? href.charCodeAt(j + 1) : 0;
					if (next === 0 || next === 47 || next === 63 || next === 35) {
						fastOk = false;
						break;
					}
					if (next === 46) {
						const after = j + 2 < len ? href.charCodeAt(j + 2) : 0;
						if (after === 0 || after === 47 || after === 63 || after === 35) {
							fastOk = false;
							break;
						}
					}
				}
			}
		}
	}

	if (fastOk) {
		host = href.slice(hostStart, end);
		whole = hashIdx < 0 ? href : href.slice(0, hashIdx);
		path = qIdx < 0 ? whole.slice(end) : whole.slice(end, qIdx);
		query = qIdx < 0 ? '' : whole.slice(qIdx + 1);
		port = hostStart === 8 ? 443 : 80;
		scheme = hostStart === 8 ? 'https' : 'http';
		originBase = href.slice(0, end);
	} else {
		try {
			url = new URL(href);
		} catch (error) {
			return false;
		}
		host = url.hostname;
		// the URL without its fragment, its port spelled out only when not the scheme's own
		const hash = href.indexOf('#');
		whole = hash < 0 ? href : href.slice(0, hash);
		path = url.pathname;
		query = url.search ? url.search.slice(1) : '';
		port = Number(url.port) || defaultPort(url.protocol);
	}
	let dotted: string | null = null;
	let originAndPath: string | null = null;
	for (let i = 0; i < filters.length; i++) {
		const raw = filters[i];
		if (!raw || typeof raw !== 'object') continue;
		const filter = raw as Record<string, unknown>;
		if (typeof filter.hostContains === 'string') {
			if (dotted === null) dotted = `.${host}`;
			if (!dotted.includes(filter.hostContains.toLowerCase())) continue;
		}
		if (typeof filter.hostEquals === 'string') {
			const eq = filter.hostEquals;
			if (eq.length !== host.length) continue;
			if (eq !== host && host !== eq.toLowerCase()) continue;
		}
		if (
			typeof filter.hostPrefix === 'string' &&
			!host.startsWith(filter.hostPrefix.toLowerCase())
		)
			continue;
		if (
			typeof filter.hostSuffix === 'string' &&
			!host.endsWith(filter.hostSuffix.toLowerCase())
		)
			continue;
		if (
			typeof filter.pathContains === 'string' &&
			!path.includes(filter.pathContains)
		)
			continue;
		if (typeof filter.pathEquals === 'string' && path !== filter.pathEquals)
			continue;
		if (
			typeof filter.pathPrefix === 'string' &&
			!path.startsWith(filter.pathPrefix)
		)
			continue;
		if (
			typeof filter.pathSuffix === 'string' &&
			!path.endsWith(filter.pathSuffix)
		)
			continue;
		if (
			typeof filter.queryContains === 'string' &&
			!query.includes(filter.queryContains)
		)
			continue;
		if (typeof filter.queryEquals === 'string' && query !== filter.queryEquals)
			continue;
		if (
			typeof filter.queryPrefix === 'string' &&
			!query.startsWith(filter.queryPrefix)
		)
			continue;
		if (
			typeof filter.querySuffix === 'string' &&
			!query.endsWith(filter.querySuffix)
		)
			continue;
		if (
			typeof filter.urlContains === 'string' &&
			!whole.includes(filter.urlContains)
		)
			continue;
		if (typeof filter.urlEquals === 'string' && whole !== filter.urlEquals)
			continue;
		if (
			typeof filter.urlMatches === 'string' &&
			!regexMatches(filter.urlMatches, whole)
		)
			continue;
		if (typeof filter.originAndPathMatches === 'string') {
			if (originAndPath === null)
				originAndPath = (originBase ?? url!.origin) + path;
			if (!regexMatches(filter.originAndPathMatches, originAndPath)) continue;
		}
		if (
			typeof filter.urlPrefix === 'string' &&
			!whole.startsWith(filter.urlPrefix)
		)
			continue;
		if (
			typeof filter.urlSuffix === 'string' &&
			!whole.endsWith(filter.urlSuffix)
		)
			continue;
		if (Array.isArray(filter.schemes)) {
			if (scheme === null) {
				const proto = url!.protocol;
				switch (proto) {
					case 'https:':
						scheme = 'https';
						break;
					case 'http:':
						scheme = 'http';
						break;
					case 'ws:':
						scheme = 'ws';
						break;
					case 'wss:':
						scheme = 'wss';
						break;
					case 'data:':
						scheme = 'data';
						break;
					case 'blob:':
						scheme = 'blob';
						break;
					case 'about:':
						scheme = 'about';
						break;
					case 'file:':
						scheme = 'file';
						break;
					default:
						scheme = proto.slice(0, -1);
				}
			}
			if (!filter.schemes.includes(scheme)) continue;
		}
		if (Array.isArray(filter.ports)) {
			let portMatch = false;
			for (let j = 0; j < filter.ports.length; j++) {
				const entry = filter.ports[j];
				if (
					Array.isArray(entry)
						? port >= Number(entry[0]) && port <= Number(entry[1])
						: port === Number(entry)
				) {
					portMatch = true;
					break;
				}
			}
			if (!portMatch) continue;
		}
		return true;
	}
	return false;
}

function defaultPort(protocol: string): number {
	switch (protocol) {
		case 'http:':
		case 'ws:':
			return 80;
		case 'https:':
		case 'wss:':
			return 443;
		case 'ftp:':
			return 21;
		default:
			return 0;
	}
}

type Listener = { fn: (...args: unknown[]) => unknown; options?: unknown };

/** one chrome.* event in one context */
export class ChromeEvent {
	listeners: Listener[] = [];
	readonly api: Record<string, unknown>;
	constructor(
		readonly context: Context,
		readonly name: string,
		changed?: () => void,
	) {
		const find = (fn: unknown) =>
			this.listeners.findIndex((listener) => listener.fn === fn);
		this.api = {
			addListener: (fn: unknown, ...options: unknown[]) => {
				if (typeof fn !== 'function')
					throw new natives.TypeError(`${name}.addListener needs a function`);
				if (find(fn) < 0) {
					this.listeners.push({
						fn: fn as Listener['fn'],
						options: options.length ? options : undefined,
					});
					changed?.();
				}
			},
			removeListener: (fn: unknown) => {
				const index = find(fn);
				if (index >= 0) {
					this.listeners.splice(index, 1);
					changed?.();
				}
			},
			hasListener: (fn: unknown) => find(fn) >= 0,
			hasListeners: () => this.listeners.length > 0,
			// a declarative event's rules (declarativeContent, webRequest's
			// old declarative API): kept, as Chrome answers them back
			addRules: (rules: unknown, cb?: unknown) => {
				const added = (Array.isArray(rules) ? rules : []).map(
					(rule: Record<string, unknown>) => {
						const rawPriority = Number(rule?.priority ?? 100);
						return {
							...rule,
							id: String(rule?.id ?? `_${++this.#ruleIds}_`),
							priority: Number.isFinite(rawPriority) ? rawPriority : 100,
						};
					},
				);
				for (const rule of added) this.#rules.set(rule.id, rule);
				answer(cb, added);
			},
			removeRules: (ids?: unknown, cb?: unknown) => {
				if (typeof ids === 'function') [cb, ids] = [ids, undefined];
				if (Array.isArray(ids))
					for (const id of ids) this.#rules.delete(String(id));
				else this.#rules.clear();
				answer(cb, undefined);
			},
			getRules: (ids?: unknown, cb?: unknown) => {
				if (typeof ids === 'function') [cb, ids] = [ids, undefined];
				if (!Array.isArray(ids)) {
					answer(cb, [...this.#rules.values()]);
					return;
				}
				if (ids.length === 0) {
					answer(cb, []);
					return;
				}
				if (ids.length === 1) {
					const hit = this.#rules.get(String(ids[0]));
					answer(cb, hit ? [hit] : []);
					return;
				}
				const out: (Record<string, unknown> & { id: string })[] = [];
				if (ids.length < 8) {
					const wanted = new Array<string>(ids.length);
					for (let i = 0; i < ids.length; i++) wanted[i] = String(ids[i]);
					for (const rule of this.#rules.values()) {
						if (wanted.includes(rule.id)) out.push(rule);
					}
				} else {
					const want = new Set<string>();
					for (let i = 0; i < ids.length; i++) want.add(String(ids[i]));
					for (const rule of this.#rules.values()) {
						if (want.has(rule.id)) out.push(rule);
					}
				}
				answer(cb, out);
			},
		};
		const answer = (cb: unknown, value: unknown) => {
			if (typeof cb === 'function')
				natives.setTimeout(() => (cb as (value: unknown) => void)(value), 0);
		};
	}
	#rules = new Map<string, Record<string, unknown> & { id: string }>();
	#ruleIds = 0;

	/** call every listener (that `accept` takes); what each returned */
	dispatch(args: unknown[], accept?: (options: unknown) => boolean): unknown[] {
		const len = this.listeners.length;
		if (!len) return [];
		if (len === 1) {
			const listener = this.listeners[0];
			if (accept && !accept(listener.options)) return [];
			try {
				return [listener.fn(...args)];
			} catch (error) {
				this.context.listenerError(error);
				return [];
			}
		}
		const snapshot = this.listeners.slice();
		const results: unknown[] = [];
		for (let i = 0; i < snapshot.length; i++) {
			const listener = snapshot[i];
			if (accept && !accept(listener.options)) continue;
			try {
				results.push(listener.fn(...args));
			} catch (error) {
				this.context.listenerError(error);
			}
		}
		return results;
	}
}

/** what a context knows of the tab it is in (the hub's answer to hello) */
export interface TabPlace {
	tabId: number;
	frameId: number;
	tab: Record<string, unknown> | null;
}

/** what a context tells the others about itself */
export interface Presence {
	ctx: string;
	kind: ContextKind;
	tabId: number;
	frameId: number;
	url: string;
	/** has runtime.onMessage listeners, runtime.onConnect listeners */
	m: boolean;
	c: boolean;
	/**
	 * a document's own content context, the one that runs what scripting
	 * and tabs inject (entry.ts contentContext); its isolated and
	 * USER_SCRIPT worlds' contexts are content contexts of the same frame
	 * that never answer an injection
	 */
	x?: true;
}

export type BusMessage = Record<string, unknown> & { t: string };

const CONTEXT_NONCE = Math.random().toString(36).slice(2);
let contexts = 0;

export class Context {
	readonly id = `${CONTEXT_NONCE}${(++contexts).toString(36)}`;
	readonly events = new Map<string, ChromeEvent>();
	lastError: { message: string } | undefined;
	lastErrorChecked = false;
	/** a USER_SCRIPT world's: its messages go to runtime.onUserScriptMessage */
	userScript = false;
	/** a document's own content context, which answers injections (Presence.x) */
	injects = false;
	place: TabPlace = { tabId: -1, frameId: -1, tab: null };
	/** settles once the hub said where the context is (content scripts, popups) */
	placed: Promise<void> = natives.Promise.resolve();
	/** the other contexts of the extension under this controller */
	readonly peers = new Map<string, Presence>();
	/** what reports its errors to the extensions page (errors.ts) */
	errors: ErrorConsole | null = null;
	/**
	 * The extension was disabled, removed or reloaded under this content
	 * context: Chrome's "Extension context invalidated." (runtime.id reads
	 * undefined, its calls fail)
	 */
	invalidated = false;
	readonly bus: BroadcastChannel;
	readonly #handlers = new Map<string, ((message: BusMessage) => void)[]>();
	#calls = 0;
	#hubCalls = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	#announce = 0;
	#displayUrl: string | undefined;
	#senderOrigin: string | undefined;

	constructor(
		readonly ext: ShippedExtension,
		/** (a page the hub says is a popup becomes one: entry.ts pageContext) */
		public kind: ContextKind,
		/** the controller's address */
		readonly channel: string,
		readonly url: string,
		/** a content document's token for the worker */
		readonly token: string | undefined,
	) {
		this.bus = new natives.BroadcastChannel(
			`${EXTENSION_BUS_PREFIX}${channel}|${ext.id}`,
		);
		this.bus.onmessage = (event) => this.#receive(event.data as BusMessage);
		this.on('presence', (message) => {
			const presence = message.p as Presence;
			if (presence.ctx !== this.id) this.peers.set(presence.ctx, presence);
		});
		this.on('bye', (message) => {
			this.peers.delete(String(message.ctx));
		});
		this.on('roll', () => this.announce());
		this.on('contextGone', () => {
			if (this.kind === 'content') this.invalidated = true;
		});
		// what the hub tells the extension's pages (action.onClicked, a
		// notification's or a menu's click)
		this.on('event', (message) => {
			if (this.kind === 'content') return;
			// a filtered event (webNavigation's): each listener's own URL filters
			const url = typeof message.url === 'string' ? message.url : null;
			this.events
				.get(String(message.name))
				?.dispatch(
					Array.isArray(message.args) ? message.args : EMPTY_ARGS,
					url === null
						? undefined
						: (options) =>
								urlFiltersMatch(
									(Array.isArray(options)
										? (options[0] as { url?: unknown } | undefined)
										: undefined
									)?.url,
									url,
								),
				);
		});
		this.on('hubr', (message) => {
			if (message.to !== this.id) return;
			const id = String(message.id);
			const waiting = this.#hubCalls.get(id);
			if (!waiting) return;
			this.#hubCalls.delete(id);
			if (typeof message.error === 'string')
				waiting.reject(new ApiError(message.error));
			else waiting.resolve(message.value);
		});
		listen(natives.global, 'pagehide', () => {
			if (this.#announce) {
				natives.clearTimeout(this.#announce);
				this.#announce = 0;
			}
			this.post({ t: 'bye', ctx: this.id });
		});
	}

	#receive(message: BusMessage) {
		if (!message || typeof message.t !== 'string') return;
		const list = this.#handlers.get(message.t);
		if (!list) return;
		for (let i = 0; i < list.length; i++)
			try {
				list[i](message);
			} catch (error) {
				this.listenerError(error);
			}
	}

	on(type: string, handler: (message: BusMessage) => void) {
		const list = this.#handlers.get(type);
		if (list) list.push(handler);
		else this.#handlers.set(type, [handler]);
	}

	post(message: BusMessage): boolean {
		try {
			this.bus.postMessage(message);
			return true;
		} catch {
			return false;
		}
	}

	/** what the others know of this context */
	presence(): Presence {
		const events = this.events;
		const out: Presence = {
			ctx: this.id,
			kind: this.kind,
			tabId: this.place.tabId,
			frameId: this.place.frameId,
			url: this.url,
			m: !!(
				events.get('runtime.onMessage')?.listeners.length ||
				events.get('runtime.onMessageExternal')?.listeners.length ||
				events.get('runtime.onUserScriptMessage')?.listeners.length
			),
			c: !!(
				events.get('runtime.onConnect')?.listeners.length ||
				events.get('runtime.onConnectExternal')?.listeners.length ||
				events.get('runtime.onUserScriptConnect')?.listeners.length
			),
		};
		if (this.injects) out.x = true;
		return out;
	}

	/** tell the others (once per task, however many listeners changed) */
	announce() {
		if (this.#announce) return;
		this.#announce = natives.setTimeout(() => {
			this.#announce = 0;
			this.post({ t: 'presence', p: this.presence() });
		}, 0) as unknown as number;
	}

	event(name: string): ChromeEvent {
		let event = this.events.get(name);
		if (!event) {
			const announces = ANNOUNCES_RE.test(name);
			event = new ChromeEvent(
				this,
				name,
				announces ? () => this.announce() : undefined,
			);
			this.events.set(name, event);
		}
		return event;
	}

	listenerError(error: unknown) {
		this.errors?.listener(error);
		natives.console.error(`${this.ext.name}: Error in event handler:`, error);
	}

	/** a call of the controller's hub (it answers over the bus) */
	hub(name: string, ...args: unknown[]): Promise<unknown> {
		const id = `${this.id}:${++this.#calls}`;
		return new natives.Promise((resolve, reject) => {
			this.#hubCalls.set(id, { resolve, reject });
			this.post({ t: 'hub', id, from: this.id, call: name, args });
		});
	}

	/** a call of the worker's backend (src/server/extensions/api.ts) */
	async worker(
		area: string,
		name: string,
		...args: unknown[]
	): Promise<unknown> {
		const response = await natives.fetch(
			`${this.channel}${EXTENSION_API_ROUTE}`,
			{
				method: 'POST',
				headers: JSON_HEADERS,
				body: natives.JSON.stringify({
					ext: this.ext.id,
					token: this.token,
					context: this.id,
					area,
					call: name,
					args,
				}),
			},
		);
		// (read as text and parsed here: an isolated world's values are its own realm's)
		const answer = natives.JSON.parse(await response.text()) as {
			value?: unknown;
			error?: string;
		};
		if (typeof answer?.error === 'string') throw new ApiError(answer.error);
		return answer?.value ?? undefined;
	}

	/** the sender a message of this context carries: an extension page's at chrome-extension://, as in Chrome */
	sender(): Record<string, unknown> {
		if (this.#displayUrl === undefined)
			this.#displayUrl = displayExtensionURL(this.url);
		if (this.#senderOrigin === undefined) {
			if (this.kind === 'content') {
				const fast = fastCanonicalOrigin(this.url);
				if (fast !== null) {
					this.#senderOrigin = fast;
				} else if (!this.url || this.url.indexOf(':') === -1) {
					this.#senderOrigin = 'null';
				} else {
					try {
						this.#senderOrigin = new URL(this.url).origin;
					} catch (error) {
						this.#senderOrigin = 'null';
					}
				}
			} else {
				this.#senderOrigin = `chrome-extension://${this.ext.id}`;
			}
		}
		const out: Record<string, unknown> = {
			id: this.ext.id,
			url: this.#displayUrl,
			origin: this.#senderOrigin,
			documentId: this.id,
			documentLifecycle: 'active',
		};
		if (this.place.tab) out.tab = copy(this.place.tab);
		if (this.place.frameId >= 0) out.frameId = this.place.frameId;
		return out;
	}

	#callback(
		cb: (...args: unknown[]) => unknown,
		error: unknown,
		value: unknown,
		hasValue: boolean,
	) {
		this.lastError =
			error === undefined ? undefined : { message: messageOf(error) };
		this.lastErrorChecked = false;
		try {
			if (error !== undefined || !hasValue) cb();
			else cb(value);
		} catch (thrown) {
			this.listenerError(thrown);
		} finally {
			if (this.lastError && !this.lastErrorChecked)
				natives.console.error(
					`Unchecked runtime.lastError: ${this.lastError.message}`,
				);
			this.lastError = undefined;
		}
	}

	/**
	 * A chrome.* method: promise-returning, or callback-taking when its last
	 * argument is a function (runtime.lastError set during the callback)
	 */
	method(
		run: (...args: any[]) => unknown,
		{ voidResult = false } = EMPTY_METHOD_OPTS,
	): (...args: unknown[]) => unknown {
		return (...args: unknown[]) => {
			// (a content script whose extension went under it: Chrome's bindings
			// throw before the call is made)
			if (this.invalidated)
				throw new natives.Error('Extension context invalidated.');
			const cb =
				typeof args[args.length - 1] === 'function'
					? (args.pop() as (...values: unknown[]) => unknown)
					: null;
			let result: Promise<unknown>;
			try {
				result = natives.Promise.resolve(run(...args));
			} catch (error) {
				result = natives.Promise.reject(error);
			}
			if (cb) {
				result.then(
					(value) =>
						this.#callback(
							cb,
							undefined,
							voidResult ? undefined : copy(value),
							!voidResult,
						),
					(error: unknown) =>
						this.#callback(
							cb,
							error ?? new natives.Error('unknown error'),
							undefined,
							false,
						),
				);
				return undefined;
			}
			return new natives.Promise((resolve, reject) => {
				result.then(
					(value) => resolve(voidResult ? undefined : copy(value)),
					(error: unknown) => reject(new natives.Error(messageOf(error))),
				);
			});
		};
	}

	/** a synchronous chrome.* method (getURL, getManifest, getMessage) */
	sync(run: (...args: any[]) => unknown): (...args: unknown[]) => unknown {
		return (...args: unknown[]) => {
			try {
				return run(...args);
			} catch (error) {
				throw new natives.Error(messageOf(error));
			}
		};
	}
}
