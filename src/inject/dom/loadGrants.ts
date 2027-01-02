import {
	IDENTITY_READ,
	IMAGES_WAITING,
	LOAD_CHANNEL,
	LOAD_HEADER,
	NAVIGATION_STAYED,
	SW_REVIVE,
	type LoadGrantMessage,
} from '../../transport/messages';
import type Client from '../Client';
import { addDocumentOpenListener } from './Client';
import type DocumentClient from './Client';
import { deferred } from './deferred';
import { seenImageNatives } from './seenImageNatives';

/**
 * This bundle's load grants (src/server/loadGrants.ts). A load the inject
 * copies for a document no service worker controls is a fetch from a
 * document one does control, which the worker judges as the load it stands
 * for only when the inject announced that very request beforehand, on a
 * MessagePort it opened to the worker before any of the page's script ran.
 * The port, the natives it is used with and the tokens are in this
 * module's scope: a request a page makes itself, whatever header it
 * carries, names no grant.
 *
 * Only a bundle that runs in a document the worker served has a channel
 * (the worker takes none from any other client). Any other bundle (an
 * about:srcdoc document's, an object's or embed's document's) goes through
 * the nearest bundle above it that has one: the request is made from that
 * bundle's realm, since a grant is for the client that announced it.
 *
 * Everything is taken when the bundle loads (the page has run nothing yet):
 * the service worker container before the Navigator module hides it, the
 * natives before the page can replace them, a channel's ports' getters
 * among them (a channel opened again is made long after the page ran).
 *
 * A worker that restarted takes a channel only with the nonce it sent this
 * client (SW_REVIVE's `load`). The bundle listens for it from the start, in
 * the capturing phase, so it hears the nonce before any listener the page
 * could add and its answer is the first the worker gets.
 */
export interface LoadSource {
	/** the client whose `nativeFetch` and sync bridge make the granted request */
	client: Client;
	/** the token to send as LOAD_HEADER with a request for `url` as `load` */
	announce(url: string, load: string): string | null;
	/**
	 * Hear the body the worker posts for the `webidentity no-cors` load of
	 * `token` (IDENTITY_READ), once; null stops listening
	 */
	expect(token: string, listener: IdentityHeard | null): void;
}

/** a FedCM endpoint's answer, as the worker read it (IDENTITY_READ) */
export type IdentityHeard = (status: number, body: string | null) => void;

type Post = (message: unknown, transfer: Transferable[]) => void;

const taken = (() => {
	try {
		// throws in a document with an opaque origin
		const container = globalThis.navigator.serviceWorker;
		return {
			container,
			controllerOf: Reflect.getOwnPropertyDescriptor(
				Reflect.getPrototypeOf(container) as object,
				'controller',
			)!.get!,
			workerPost: globalThis.ServiceWorker.prototype.postMessage as Post,
			portPost: globalThis.MessagePort.prototype.postMessage as Post,
			portStart: globalThis.MessagePort.prototype.start,
			portClose: globalThis.MessagePort.prototype.close,
			Channel: globalThis.MessageChannel,
			port1Of: Reflect.getOwnPropertyDescriptor(
				globalThis.MessageChannel.prototype,
				'port1',
			)!.get!,
			port2Of: Reflect.getOwnPropertyDescriptor(
				globalThis.MessageChannel.prototype,
				'port2',
			)!.get!,
			own: Reflect.getOwnPropertyDescriptor,
			listen: globalThis.EventTarget.prototype.addEventListener,
			dataOf: Reflect.getOwnPropertyDescriptor(
				globalThis.MessageEvent.prototype,
				'data',
			)!.get!,
			random: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
			now: Date.now,
		};
	} catch (error) {
		return null;
	}
})();

/** how long an announced load is told again to a worker that restarted */
const RETOLD_MS = 5_000;

let port: MessagePort | null = null;
const recent: (LoadGrantMessage & { at: number })[] = [];
/** this bundle's own, or the one it goes through; undefined until asked */
let source: LoadSource | null | undefined;
let first: Client | null = null;
/** whether this realm watches its images (IMAGES_WAITING) */
let watching = false;
/** who waits for which token's IDENTITY_READ (no prototype: no key is the page's) */
const heard: Record<string, IdentityHeard> = Object.create(null);

const ALPHABET =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const TOKEN_BYTES = new Uint8Array(22);
const EMPTY: unknown[] = [];
const ABOUT_BLANK_RE = /^about:blank([?#]|$)/;

function trimRecent(since: number) {
	let write = 0;
	for (let i = 0; i < recent.length; i++)
		if (recent[i].at >= since) recent[write++] = recent[i];
	recent.length = write;
}

/** a token: 22 random characters of base64url (132 bits) */
function mint(): string {
	taken!.random(TOKEN_BYTES);
	let text = '';
	for (let i = 0; i < TOKEN_BYTES.length; i++)
		text += ALPHABET[TOKEN_BYTES[i] & 63];
	return text;
}

/**
 * Open a channel to the worker that controls this realm. The first is used
 * at once (announcements follow it in order); one opened again, for a
 * worker that restarted, only once the worker says it took it: a worker
 * that did not restart takes no second one, and one that did takes the one
 * that carries its nonce (`answer`).
 */
function open(directory: string, answer?: string): boolean {
	if (!taken) return false;
	try {
		const controller = Reflect.apply(
			taken.controllerOf,
			taken.container,
			[],
		) as ServiceWorker | null;
		if (!controller) return false;
		const channel = new taken.Channel();
		const mine = Reflect.apply(taken.port1Of, channel, []) as MessagePort;
		const theirs = Reflect.apply(taken.port2Of, channel, []) as MessagePort;
		if (port === null) port = mine;
		Reflect.apply(taken.listen, mine, [
			'message',
			(event: MessageEvent) => {
				if (port === mine) {
					const data = Reflect.apply(taken.dataOf, event, []) as unknown;
					// a FedCM endpoint's body, for the flow that waits for it
					// (own values only: the message's prototypes are the page's)
					const read =
						typeof data === 'object' && data !== null
							? (taken.own(data, IDENTITY_READ)?.value as unknown)
							: undefined;
					if (typeof read === 'object' && read !== null) {
						const token = taken.own(read, 'token')?.value as unknown;
						const status = taken.own(read, 'status')?.value as unknown;
						const body = taken.own(read, 'body')?.value as unknown;
						const listener = typeof token === 'string' ? heard[token] : null;
						if (!listener) return;
						delete heard[token as string];
						listener(
							typeof status === 'number' ? status : 0,
							typeof body === 'string' ? body : null,
						);
						return;
					}
					// the worker's word that the navigation this document started
					// was answered with no document (a 204, a download): the
					// host's load of the frame is over (Frame's `stayed`)
					if (data === NAVIGATION_STAYED && first) {
						(first as DocumentClient).postToHost({ [NAVIGATION_STAYED]: true });
						return;
					}
					// the worker's word that an image of this document waits for
					// a connection: the document watches its images from now on
					if (!watching && first && data === IMAGES_WAITING) {
						watching = true;
						try {
							const client = first as DocumentClient;
							watching = deferred('seenImages')(
								client,
								seenImageNatives,
								addDocumentOpenListener,
							);
						} catch (error) {
							// no parts to be had: its requests wait as they are
						}
					}
					return;
				}
				port = mine;
				trimRecent(taken.now() - RETOLD_MS);
				for (const { token, url, load } of recent)
					Reflect.apply(taken.portPost, mine, [{ token, url, load }, EMPTY]);
			},
		]);
		Reflect.apply(taken.portStart, mine, []);
		Reflect.apply(taken.workerPost, controller, [
			{
				[LOAD_CHANNEL]:
					answer === undefined ? { directory } : { directory, answer },
			},
			[theirs],
		]);
		return true;
	} catch (error) {
		return false;
	}
}

function announce(url: string, load: string): string | null {
	if (!taken || !port) return null;
	try {
		const token = mint();
		Reflect.apply(taken.portPost, port, [{ token, url, load }, EMPTY]);
		const at = taken.now();
		recent.push({ token, url, load, at });
		if (recent.length > 64) trimRecent(at - RETOLD_MS);
		return token;
	} catch (error) {
		return null;
	}
}

/**
 * The bundle's first client (its own realm's), made before any of the
 * page's script runs: when the realm is a document the worker served, the
 * channel is opened now, and opened again when the worker says it
 * restarted (SW_REVIVE).
 */
export function initLoads(client: Client) {
	if (first) return;
	first = client;
	let routed = false;
	try {
		const { origin, href } = globalThis.location;
		routed = href.startsWith(`${origin}${client.directory}`);
	} catch (error) {
		// a realm with no location: no channel
	}
	if (!routed || !taken || !open(client.directory)) return;
	source = {
		client,
		announce,
		expect: (token, listener) => {
			if (listener) heard[token] = listener;
			else delete heard[token];
		},
	};
	const onRevive = (event: MessageEvent) => {
		// the worker's, not one the page dispatched (isTrusted is the
		// event's own, and cannot be redefined)
		if (!event.isTrusted) return;
		const data = Reflect.apply(taken.dataOf, event, []) as unknown;
		if (typeof data !== 'object' || data === null) return;
		// own values only: the message is the worker's, its prototypes
		// are the page's
		const revive = taken.own(data, SW_REVIVE)?.value as unknown;
		if (typeof revive !== 'object' || revive === null) return;
		const nonce = taken.own(revive, 'load')?.value as unknown;
		open(client.directory, typeof nonce === 'string' ? nonce : undefined);
	};
	try {
		Reflect.apply(taken.listen, taken.container, [
			'message',
			onRevive,
			// before any listener the page adds, whatever phase it asks for
			true,
		]);
	} catch (error) {
		// nothing to hear: the channel stays as it is
	}
	// Close the entangled MessagePort when the document leaves for good so
	// Gecko's cycle collector can reclaim this realm and its subframes
	// instead of pinning every navigated-away document via LOAD_CHANNEL.
	const onHide = (event: Event) => {
		if (!event.isTrusted || (event as PageTransitionEvent).persisted || !port)
			return;
		try {
			Reflect.apply(taken.portPost, port, [null, EMPTY]);
			Reflect.apply(taken.portClose, port, []);
		} catch (error) {
			// ignore
		}
		port = null;
	};
	const listenHide = () =>
		Reflect.apply(taken.listen, globalThis, ['pagehide', onHide, true]);
	listenHide();
	addDocumentOpenListener(globalThis, listenHide);
}

/**
 * What this bundle's copies are fetched through: its own channel, or the
 * one the bundle above its realm goes through (asked once). Null when
 * there is none: a copy is then an ordinary request.
 */
export function loadSource(): LoadSource | null {
	if (source !== undefined) return source;
	source = null;
	if (!first?.isDOM) return source;
	try {
		const above = (first as unknown as { parent?: typeof globalThis }).parent;
		if (above && above !== first.global) {
			const next = (above as unknown as Record<string, unknown>)[
				first.names.client
			] as { loadSource?: () => LoadSource | null } | undefined;
			if (typeof next?.loadSource === 'function') source = next.loadSource();
		}
	} catch (error) {
		// a parent of another origin: none
	}
	return source;
}

/**
 * Fetch `url` (a routed URL) as the load `load` names, for a document of
 * `client`: announced, then made from the realm that announced it. With
 * nothing to announce through, the request is an ordinary one.
 */
export function loadFetch(
	client: Client,
	url: string,
	load: string,
	init?: RequestInit,
): Promise<Response> {
	const from = loadSource();
	const token = from
		? from.announce(
				url,
				(client as Partial<DocumentClient>).crossCarried ? `^${load}` : load,
			)
		: null;
	if (!from || token === null) return client.routedFetch(url, init);
	// the grant's token rides alongside the caller's headers (a request that
	// names a load still sends its own Accept, Content-Type and the rest); every
	// caller passes a plain header record or none
	const headers = init?.headers
		? { ...init.headers, [LOAD_HEADER]: token }
		: { [LOAD_HEADER]: token };
	init = init ? { ...init, headers } : { headers };
	// from another document's realm the referrer would be that document's
	// URL: an about:blank document's own strips to none (Client.routedFetch)
	if (from.client !== client)
		try {
			if (ABOUT_BLANK_RE.test(client.global.location.href)) init.referrer = '';
		} catch (error) {
			// a window being torn down: as the realm's
		}
	return from.client.nativeFetch(url, init);
}
