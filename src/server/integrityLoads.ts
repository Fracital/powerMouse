// What the worker keeps between the loads of a document for subresource
// integrity (src/sri.ts) beyond the mark a route carries: an import map's
// `integrity`, by the URL of each module it names. The inject gives a
// document's maps over the synchronous bridge as it writes them, before any
// module of theirs is asked for (IMPORT_MAP_ROUTE), and a module script's
// route without a mark of its own is checked against it, as natively a
// module script without an `integrity` attribute is. No response bytes are
// kept: a refused stylesheet asked for again is answered with bytes made to
// fail (REFUSED_FRAGMENT).
import type { RouteContext } from '../transport/messages';
import type Router from './Router';
import { json } from './Router';

/** the documents whose import maps are kept, the least recently given first out */
const MAP_CLIENTS = 256;
/** per document, its import maps' integrity by module URL */
const maps = new Map<string, Map<string, string>>();
const IMPORTMAP_ROUTE = /^\/sri\/importmap$/;

/** the integrity a document's import maps give the module at `url` (no fragment), if any */
export function importMapIntegrity(
	clientId: string | undefined,
	url: string,
): string | null {
	if (!clientId || !maps.size) return null;
	const map = maps.get(clientId);
	if (!map) return null;
	const hash = url.indexOf('#');
	return map.get(hash === -1 ? url : url.slice(0, hash)) ?? null;
}

export function registerIntegrityLoads(router: Router) {
	router.routes.set(
		IMPORTMAP_ROUTE,
		async (request: Request, _url: string, context?: RouteContext) => {
			const clientId = context?.clientId;
			let entries: unknown;
			try {
				[entries] = (await request.json()) as unknown[];
			} catch (error) {
				return json(400, null);
			}
			if (!clientId || !Array.isArray(entries)) return json(200, false);
			if (!entries.length) return json(200, true);
			const existing = maps.get(clientId);
			const map = existing ?? new Map<string, string>();
			if (existing) maps.delete(clientId);
			maps.set(clientId, map);
			// a later map's entry for a URL an earlier one named is ignored, as
			// the browser merges them
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				if (
					Array.isArray(entry) &&
					typeof entry[0] === 'string' &&
					typeof entry[1] === 'string' &&
					!map.has(entry[0])
				)
					map.set(entry[0], entry[1]);
			}
			if (!existing)
				while (maps.size > MAP_CLIENTS) maps.delete(maps.keys().next().value!);
			return json(200, true);
		},
	);
}
