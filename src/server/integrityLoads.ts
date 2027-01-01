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
import { json } from './Router';
import type Router from './Router';

/** the documents whose import maps are kept, the least recently given first out */
const MAP_CLIENTS = 256;
/** the most module URLs kept per document */
const MAX_ENTRIES = 2048;
/** per document, its import maps' integrity by module URL */
const maps = new Map<string, Map<string, string>>();
const IMPORTMAP_ROUTE = /^\/sri\/importmap$/;

function stripHash(url: string): string {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
}

/** the integrity a document's import maps give the module at `url` (no fragment), if any */
export function importMapIntegrity(
	clientId: string | undefined,
	url: string,
): string | null {
	if (!clientId || !maps.size) return null;
	const map = maps.get(clientId);
	if (!map) return null;
	return map.get(stripHash(url)) ?? null;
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
			let map = existing;
			// a later map's entry for a URL an earlier one named is ignored, as
			// the browser merges them
			for (let i = 0; i < entries.length; i++) {
				if (map && map.size >= MAX_ENTRIES) break;
				const entry = entries[i];
				if (
					!Array.isArray(entry) ||
					typeof entry[0] !== 'string' ||
					typeof entry[1] !== 'string'
				)
					continue;
				const key = stripHash(entry[0]);
				if (!key) continue;
				if (!map) map = new Map<string, string>();
				if (!map.has(key)) map.set(key, entry[1]);
			}
			if (map) {
				if (existing) maps.delete(clientId);
				else if (maps.size >= MAP_CLIENTS) {
					let removed = 0;
					const target = Math.max(1, MAP_CLIENTS >> 3);
					for (const oldest of maps.keys()) {
						maps.delete(oldest);
						if (++removed >= target) break;
					}
				}
				maps.set(clientId, map);
			}
			return json(200, true);
		},
	);
}
