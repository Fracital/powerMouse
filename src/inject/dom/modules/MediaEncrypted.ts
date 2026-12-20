import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { LazyWeakMap } from '../../ownCollections';
import type DocumentClient from '../Client';
import CanvasTaintModule from './CanvasTaint';

type Getter = (this: unknown) => unknown;

const EMPTY: [] = [];
const PROPS = ['initDataType', 'initData'] as const;

/**
 * The encrypted event carries a media's init data (its key ids) only when
 * the media is CORS-same-origin: Chrome gives another origin's media loaded
 * without CORS an empty initDataType and an empty initData. Every route is
 * same-origin to the browser, so another site's media gave the page its key
 * ids. The browser's event of media that taints (CanvasTaint's verdict)
 * reads as Chrome's does; an event the page made keeps what it was made
 * with.
 */
export default class MediaEncryptedModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const global = client.global as typeof client.global & {
			MediaEncryptedEvent?: { prototype: object };
		};
		const proto = global.MediaEncryptedEvent?.prototype;
		const canvasTaint = client.getModule(CanvasTaintModule);
		if (!proto || !canvasTaint) return;
		const proxyModule = client.getModule(ProxyModule)!;
		const target = Reflect.getOwnPropertyDescriptor(
			global.Event.prototype,
			'target',
		)!.get as Getter;
		/** the empty init data of each event that hides its own */
		const hidden = new LazyWeakMap<object, ArrayBuffer>();
		const hiddenBuffer = (event: unknown): ArrayBuffer | undefined => {
			const existing = hidden.get(event as object);
			if (existing) return existing;
			// (isTrusted is the event's own, and the page cannot change it)
			if (!(event as Event).isTrusted) return undefined;
			// the browser fires it from the media's bytes, which may be before
			// the element says it has any (readyState 0): the verdict is asked
			// as for an element with data
			if (!canvasTaint.taints(Reflect.apply(target, event, EMPTY), true))
				return undefined;
			const empty = new global.ArrayBuffer(0);
			hidden.set(event as object, empty);
			return empty;
		};
		for (const name of PROPS) {
			const descriptor = Reflect.getOwnPropertyDescriptor(proto, name);
			if (!descriptor?.get) continue;
			Reflect.defineProperty(proto, name, {
				...descriptor,
				get: proxyModule.wrapFunction(descriptor.get, (get, that, args) => {
					// the native getter first: it throws for anything else
					const value = Reflect.apply(get, that, args);
					const buf = hiddenBuffer(that);
					if (!buf) return value;
					return name === 'initDataType' ? '' : buf;
				}),
			});
		}
	}
}
