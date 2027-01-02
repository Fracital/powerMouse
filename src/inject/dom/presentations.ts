// The presentation ids a site's documents were handed, a deferred part of
// the document bundle (./deferredParts.ts), evaluated at a realm's first
// PresentationRequest start() or reconnect() or connectionavailable event
// (the Storage module hooks those before any page script ran).
//
// PresentationRequest.reconnect(id) joins a presentation a document of the
// origin started, and the browser's origin is every proxied site's: a site
// joins only the presentations its own documents were handed (start,
// reconnect, a connectionavailable event), whose ids are kept in the proxy
// origin's own localStorage beside the Storage module's stamps. Any other id
// is one the browser does not know, and the module asks for an id no
// presentation has, so the browser answers so.
//
// The id is read with the getter of the connection's own prototype, found
// at the first connection (reading PresentationConnection at load would
// make the interface in every frame). A page that changed that getter first
// only lies to itself: an id it makes up joins a presentation only when the
// browser has one of that id, and those are the browser's random ones.
//
// This file's top level reads no global (it may be evaluated after page
// scripts ran).
import type DocumentClient from './Client';

function isPlainJsonString(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
			return false;
	}
	return true;
}

function serializePlainStringArray(items: string[]): string {
	const len = items.length;
	if (len === 0) return '[]';
	if (len === 1) {
		const a = items[0];
		return isPlainJsonString(a) ? `["${a}"]` : JSON.stringify(items);
	}
	if (len === 2) {
		const a = items[0];
		const b = items[1];
		return isPlainJsonString(a) && isPlainJsonString(b)
			? `["${a}","${b}"]`
			: JSON.stringify(items);
	}
	if (len === 3) {
		const a = items[0];
		const b = items[1];
		const c = items[2];
		return isPlainJsonString(a) && isPlainJsonString(b) && isPlainJsonString(c)
			? `["${a}","${b}","${c}"]`
			: JSON.stringify(items);
	}
	return JSON.stringify(items);
}

/** the proxy origin's own localStorage, and its native members */
export interface PresentationStore {
	stamps: Storage;
	getItem: Storage['getItem'];
	setItem: Storage['setItem'];
}

export interface PresentationIds {
	/** whether the site's documents were handed a presentation of `id` */
	known(id: string): boolean;
	/** keeps the id of a connection the page is handed, and hands it on */
	learn<T>(connection: T): T;
}


export function presentationIds(
	client: DocumentClient,
	store: PresentationStore,
): PresentationIds {
	let idOf: (() => string) | undefined;
	const listKey = () => `$stomp$presentations:${client.nativeKey}`;
	const list = (key: string): string[] | null => {
		try {
			const raw = Reflect.apply(store.getItem, store.stamps, [key]) as
				string | null;
			if (!raw) return null;
			const parsed: unknown = JSON.parse(raw);
			return Array.isArray(parsed) ? (parsed as string[]) : null;
		} catch (error) {
			return null;
		}
	};
	return {
		known(id) {
			const ids = list(listKey());
			if (!ids) return false;
			for (let i = 0; i < ids.length; i++) if (ids[i] === id) return true;
			return false;
		},
		learn(connection) {
			try {
				idOf ??= Reflect.getOwnPropertyDescriptor(
					Reflect.getPrototypeOf(connection as object)!,
					'id',
				)!.get as () => string;
				const id = Reflect.apply(idOf, connection, []);
				const key = listKey();
				const prev = list(key);
				const kept: string[] = [];
				if (prev) {
					for (let i = 0; i < prev.length; i++) {
						const other = prev[i];
						if (other !== id) kept[kept.length] = other;
					}
				}
				if (kept.length > 31) {
					const drop = kept.length - 31;
					for (let i = 0; i < 31; i++) kept[i] = kept[i + drop];
					kept.length = 31;
				}
				kept[kept.length] = id;
				Reflect.apply(store.setItem, store.stamps, [
					key,
					serializePlainStringArray(kept),
				]);
			} catch (error) {
				// no store of its own (an opaque origin): nothing to rejoin
			}
			return connection;
		},
	};
}
