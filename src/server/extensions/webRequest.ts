// chrome.webRequest from the request path (docs/extensions.md "webRequest"):
// a background context tells the worker which events it listens to, for
// which URLs and types (extapi `webRequest`), and the worker asks it as the
// request goes: onBeforeRequest beside the blocker's decision, before the
// caches; onBeforeSendHeaders and onHeadersReceived around the transport's
// fetch; onCompleted and onErrorOccurred from the request log. Only a
// listener whose filter matches is asked, over the extension's own channel
// (no host page in between), and a blocking one only when the extension
// may block: MV2 with webRequestBlocking, or installed by policy. A
// blocking listener that does not answer within the budget lets the request
// go on, and is dropped once it has missed one.
import { matchesAny } from '../../extensions/match';
import type {
	WebRequestDetails,
	WebRequestListener,
	WebRequestVerdict,
} from '../../extensions/types';
import { EXTENSION_BUS_PREFIX } from '../../transport/messages';
import { fastCanonicalOrigin } from '../../urlShape';
import { webStoreRequest } from '../dnr';
import { extensionState } from './store';

/** how long a request waits for the blocking listeners (Chrome has no bound; a page cannot wait forever) */
export const WEB_REQUEST_BUDGET_MS = 500;

interface Registration {
	context: string;
	channel: string;
	extensionId: string;
	listeners: WebRequestListener[];
}

/** a request's webRequest type from its fetch destination */
export function webRequestType(
	destination: string,
	navigation: boolean,
	top: boolean,
): string {
	switch (destination) {
		case 'document':
			return top ? 'main_frame' : 'sub_frame';
		case 'iframe':
		case 'frame':
			return 'sub_frame';
		case 'style':
			return 'stylesheet';
		case 'script':
		case 'worker':
		case 'sharedworker':
		case 'serviceworker':
			return destination === 'script' ? 'script' : 'other';
		case 'image':
			return 'image';
		case 'font':
			return 'font';
		case 'object':
		case 'embed':
			return 'object';
		case 'audio':
		case 'video':
		case 'track':
			return 'media';
		case 'report':
			return 'csp_report';
		case 'websocket':
			return 'websocket';
		case '':
		case 'empty':
		case 'fetch':
			return navigation ? (top ? 'main_frame' : 'sub_frame') : 'xmlhttprequest';
		default:
			return 'other';
	}
}

const STATE_KEY = 'webRequest';
const isCompleteEvent = (event: string): boolean =>
	event === 'onCompleted' ||
	event === 'onErrorOccurred' ||
	event === 'onResponseStarted';
const ignore = () => {};

export class WebRequests {
	#registrations = new Map<string, Registration>();
	#loaded: Promise<void> | null = null;
	#buses = new Map<string, BroadcastChannel>();
	#waiting = new Map<string, (verdict: WebRequestVerdict | null) => void>();
	#counter = 0;
	/** whether any listener at all is registered (the request path's synchronous question) */
	any = false;
	/** listens for an event that the log feeds (onCompleted, onErrorOccurred, onResponseStarted) */
	completes = false;

	load(): Promise<void> {
		if (!this.#loaded) {
			const run = async () => {
				try {
					const kept = (await extensionState.get('_', STATE_KEY)) as
						Registration[] | undefined;
					for (const registration of kept ?? [])
						if (!this.#registrations.has(registration.context))
							this.#registrations.set(registration.context, registration);
				} catch {
					// no store: what registers from now on
					if (this.#loaded === pending) this.#loaded = null;
				}
				this.#changed(false);
			};
			const pending = run();
			this.#loaded = pending;
		}
		return this.#loaded;
	}

	#changed(save = true) {
		let any = false;
		let completes = false;
		for (const registration of this.#registrations.values()) {
			const { listeners } = registration;
			if (!listeners.length) continue;
			any = true;
			if (!completes) {
				for (let i = 0; i < listeners.length; i++) {
					if (isCompleteEvent(listeners[i].event)) {
						completes = true;
						break;
					}
				}
			}
			if (any && completes) break;
		}
		this.any = any;
		this.completes = completes;
		if (save)
			extensionState
				.put('_', STATE_KEY, [...this.#registrations.values()])
				.catch(ignore);
	}

	/** a background context's listeners, all of them (none: it went away) */
	async register(
		context: string,
		channel: string,
		extensionId: string,
		listeners: WebRequestListener[],
		mayBlock: boolean,
	) {
		await this.load();
		if (!listeners.length) this.#registrations.delete(context);
		else
			this.#registrations.set(context, {
				context,
				channel,
				extensionId,
				listeners: listeners.map((listener) => ({
					...listener,
					extensionId,
					blocking: listener.blocking && mayBlock,
				})),
			});
		this.#changed();
	}

	/** an extension went away or was turned off */
	forget(extensionId: string) {
		let changed = false;
		for (const [context, registration] of this.#registrations) {
			if (registration.extensionId !== extensionId) continue;
			this.#registrations.delete(context);
			changed = true;
			if (this.#waiting.size > 0) {
				const prefix = `${context}:`;
				for (const [id, resolve] of this.#waiting)
					if (id.startsWith(prefix)) resolve(null);
			}
		}
		const busSuffix = `|${extensionId}`;
		for (const [name, bus] of this.#buses) {
			if (!name.endsWith(busSuffix)) continue;
			bus.onmessage = null;
			try {
				bus.close();
			} catch {
				// already closed during worker teardown
			}
			this.#buses.delete(name);
		}
		if (changed) this.#changed();
	}

	#bus(name: string): BroadcastChannel | null {
		let bus = this.#buses.get(name);
		if (!bus) {
			if (typeof BroadcastChannel === 'undefined') return null;
			try {
				bus = new BroadcastChannel(name);
			} catch {
				return null;
			}
			bus.onmessage = (event) => {
				const data = event.data as {
					t?: string;
					id?: string;
					verdict?: WebRequestVerdict | null;
				};
				if (data?.t !== 'wr-reply' || typeof data.id !== 'string') return;
				this.#waiting.get(data.id)?.(data.verdict ?? null);
			};
			this.#buses.set(name, bus);
		}
		return bus;
	}

	/**
	 * Tell the listeners of `event` whose filter takes the request; with
	 * `blocking`, wait for the blocking ones (within the budget) and merge
	 * what they answered. Null: nothing changes.
	 */
	async dispatch(
		channel: string,
		event: WebRequestListener['event'],
		details: WebRequestDetails,
		enabled: (extensionId: string, url: string, tabId: number) => boolean,
	): Promise<WebRequestVerdict | null> {
		if (!this.any) return null;
		// (the Web Store's requests no extension sees, as no rule acts on them)
		if (details.initiator === 'https://chromewebstore.google.com') return null;
		const url = details.url;
		const maybeStore =
			url.includes('chromewebstore.google.com') ||
			url.includes('chrome.google.com');
		if (maybeStore || fastCanonicalOrigin(url) === null) {
			if (!url.includes(':')) return null;
			try {
				if (webStoreRequest(new URL(url))) return null;
			} catch (error) {
				return null;
			}
		}
		let waits: Promise<WebRequestVerdict | null>[] | null = null;
		for (const registration of this.#registrations.values()) {
			if (registration.channel !== channel) continue;
			if (!enabled(registration.extensionId, details.url, details.tabId))
				continue;
			const { listeners } = registration;
			let matched = false;
			let blocking = false;
			let wantsReqHeaders = false;
			let wantsResHeaders = false;
			for (let i = 0; i < listeners.length; i++) {
				const listener = listeners[i];
				if (listener.event !== event) continue;
				if (listener.types?.length && !listener.types.includes(details.type))
					continue;
				if (!matchesAny(listener.urls, details.url)) continue;
				matched = true;
				if (listener.blocking) blocking = true;
				const { extra } = listener;
				if (extra && (!wantsReqHeaders || !wantsResHeaders)) {
					for (let j = 0; j < extra.length; j++) {
						const flag = extra[j];
						if (flag === 'requestHeaders') wantsReqHeaders = true;
						else if (flag === 'responseHeaders') wantsResHeaders = true;
					}
				}
			}
			if (!matched) continue;
			const told: WebRequestDetails = { ...details };
			if (!wantsReqHeaders) delete told.requestHeaders;
			if (!wantsResHeaders) delete told.responseHeaders;
			delete told.client;
			const id = `${registration.context}:${++this.#counter}`;
			const message = {
				t: 'wr',
				id,
				context: registration.context,
				event,
				details: told,
				client: details.client ?? '',
				blocking,
			};
			const bus = this.#bus(
				`${EXTENSION_BUS_PREFIX}${channel}|${registration.extensionId}`,
			);
			if (!bus) continue;
			if (!blocking) {
				try {
					bus.postMessage(message);
				} catch {
					// channel closed or message uncloneable
				}
				continue;
			}
			(waits ??= []).push(
				new Promise<WebRequestVerdict | null>((resolve) => {
					let settled = false;
					const timer = setTimeout(() => {
						if (settled) return;
						// a listener that misses its budget once is gone (its page
						// is, most likely): no later request waits for it
						this.#registrations.delete(registration.context);
						this.#changed();
						finish(null);
					}, WEB_REQUEST_BUDGET_MS);
					const finish = (verdict: WebRequestVerdict | null) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						this.#waiting.delete(id);
						resolve(verdict);
					};
					this.#waiting.set(id, finish);
					try {
						bus.postMessage(message);
					} catch {
						finish(null);
					}
				}),
			);
		}
		if (!waits) return null;
		const verdicts = await Promise.all(waits);
		// as Chrome merges: a cancel wins; then the first redirect; the
		// headers of the last listener that changed them
		const merged: WebRequestVerdict = {};
		let hasMerged = false;
		for (let i = 0; i < verdicts.length; i++) {
			const verdict = verdicts[i];
			if (!verdict) continue;
			if (verdict.cancel) return { cancel: true };
			if (verdict.redirectUrl && !merged.redirectUrl) {
				merged.redirectUrl = verdict.redirectUrl;
				hasMerged = true;
			}
			if (verdict.requestHeaders) {
				merged.requestHeaders = verdict.requestHeaders;
				hasMerged = true;
			}
			if (verdict.responseHeaders) {
				merged.responseHeaders = verdict.responseHeaders;
				hasMerged = true;
			}
		}
		return hasMerged ? merged : null;
	}
}

export const webRequests = new WebRequests();
