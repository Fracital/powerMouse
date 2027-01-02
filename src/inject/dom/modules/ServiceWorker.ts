import type { ControlInfo, PageEvent } from '../../../serviceWorkerTypes';
import { SW_CONTROL, SW_EVENT } from '../../../transport/messages';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import DocumentClient from '../Client';
import { deferred } from '../deferred';
import type { Emulated } from './serviceWorkerEmulation';

const SW_GLOBALS = [
	'ServiceWorkerContainer',
	'ServiceWorkerRegistration',
	'ServiceWorker',
	'NavigationPreloadManager',
];
const EMPTY_PORTS: MessagePort[] = [];

/**
 * `navigator.serviceWorker` for a proxied page, backed by the emulated
 * service workers STomp's own worker runs (docs/service-workers.md). Only
 * unless `serviceWorkers` is off; then the Navigator module removes the API.
 */
export default class ServiceWorkerModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const global = client.global;
		const control = Reflect.get(global, SW_CONTROL) as ControlInfo | undefined;
		Reflect.deleteProperty(global, SW_CONTROL);
		if (!client.serviceWorkers) return;
		if (
			typeof global.ServiceWorkerContainer !== 'function' ||
			!('serviceWorker' in global.Navigator.prototype)
		)
			return;
		// a page of a plain http site is no secure context: natively it has
		// no service workers at all
		const pageUrl = client.url.url;
		if (!trustworthy(pageUrl)) {
			for (const name of SW_GLOBALS) Reflect.deleteProperty(global, name);
			Reflect.deleteProperty(global.Navigator.prototype, 'serviceWorker');
			return;
		}
		const proxyModule = client.getModule(ProxyModule)!;
		const pageOrigin = pageUrl.origin;
		const origin = () => pageOrigin;
		// an event of this document's registrations: its origin's, in its
		// partition (a site framed by another has registrations of its own)
		const ownEvent = (event: PageEvent) =>
			event.origin === pageOrigin &&
			(event.partition ?? '') === client.partition;
		// the registration that controls this document, from its shell: only
		// its own origin's and partition's
		const own =
			control &&
			control.registration.scope.startsWith(pageOrigin) &&
			(control.partition ?? '') === client.partition
				? control
				: undefined;
		// the objects, and the few hundred member hooks behind them, are made
		// when the page first reads navigator.serviceWorker (or a worker of
		// its site speaks to it), so a frame that never does pays nothing for
		// them; a document a worker controls makes them at once. What makes
		// them is a deferred part of the bundle (../deferred.ts): a frame
		// that never reads it does not evaluate that code either
		let emulated: Emulated | undefined;
		const emulate = () =>
			(emulated ??= deferred('emulateServiceWorker')(
				client,
				own,
				proxyModule,
				origin,
				ownEvent,
			));
		if (own) emulate();
		client.onServiceWorkerEvent((message) => {
			const data = message.data as Record<string, unknown> | null;
			if (typeof data !== 'object' || data === null || !(SW_EVENT in data))
				return;
			const event = data[SW_EVENT] as PageEvent;
			if (!ownEvent(event)) return;
			emulate().handle(
				event,
				message.ports.length ? [...message.ports] : EMPTY_PORTS,
			);
		});

		// the native container's own calls never register anything: only
		// this module's container answers them
		const navigatorDescriptor = Reflect.getOwnPropertyDescriptor(
			global.Navigator.prototype,
			'serviceWorker',
		)!;
		Reflect.defineProperty(global.Navigator.prototype, 'serviceWorker', {
			...navigatorDescriptor,
			get: proxyModule.wrapFunction(
				navigatorDescriptor.get!,
				(target, that, args) => {
					// (anything but this window's navigator is the browser's to
					// answer: its Illegal invocation for what is no Navigator)
					if (that !== global.navigator)
						return Reflect.apply(target, that, args);
					// an opaque origin has no service workers (Chrome's words, a
					// deferred part, ../rareReads.ts: the getter throws without it)
					if (client.opaqueRequests)
						throw deferred('opaqueRefusal')(global, 'serviceWorker');
					return emulate().container;
				},
			),
		});
	}
}

function isLoopbackV4(h: string): boolean {
	const len = h.length;
	if (len < 9 || len > 15 || !h.startsWith('127.')) return false;
	let dots = 0;
	let digits = 0;
	for (let i = 4; i < len; i++) {
		const c = h.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			if (++digits > 3) return false;
		} else if (c === 46) {
			if (digits === 0 || ++dots > 2) return false;
			digits = 0;
		} else {
			return false;
		}
	}
	return dots === 2 && digits > 0;
}

/** what Chrome counts as a secure context's origin: https, and the loopback hosts */
export function trustworthy(url: URL): boolean {
	if (url.protocol === 'https:') return true;
	const host = url.hostname;
	return (
		url.protocol === 'http:' &&
		(host === 'localhost' ||
			host.endsWith('.localhost') ||
			host === '[::1]' ||
			isLoopbackV4(host))
	);
}
