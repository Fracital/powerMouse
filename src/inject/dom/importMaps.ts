// A page's import map as its document gives it to the browser
// (DocumentClient routeImportMap), a deferred part of the document bundle
// (./deferredParts.ts), made at a document's first import map: few pages
// have one, and their frames fewer.
import { rewriteImportMap } from '../../importMap';
import { IMPORT_MAP_ROUTE } from '../../sri';
import type DocumentClient from './Client';

/**
 * An import map's `integrity` (its JSON `text`, as the page wrote it) goes
 * to the worker before the browser has the map, so before any module it
 * names is asked for: the worker checks a module script whose element
 * named no integrity of its own against it (server/integrityLoads.ts).
 * The keys are URLs, resolved against the document's base as the browser
 * resolves them; the routed modules never match them in the browser.
 */
function noteIntegrity(client: DocumentClient, text: string) {
	const bridge = client.syncBridge;
	if (!bridge || (!text.includes('integrity') && !text.includes('\\u'))) return;
	let integrity: unknown;
	try {
		integrity = (JSON.parse(text) as { integrity?: unknown })?.integrity;
	} catch (error) {
		return;
	}
	if (
		typeof integrity !== 'object' ||
		integrity === null ||
		Array.isArray(integrity)
	)
		return;
	const map = integrity as Record<string, unknown>;
	const keys = Object.keys(map);
	if (!keys.length) return;
	const base = client.baseHref;
	const entries: [string, string][] = [];
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		const value = map[key];
		if (typeof value !== 'string') continue;
		try {
			const href = new URL(key, base).href;
			const hash = href.indexOf('#');
			entries.push([hash < 0 ? href : href.slice(0, hash), value]);
		} catch (error) {
			// not a URL: the browser ignores the entry
		}
	}
	if (!entries.length) return;
	try {
		bridge.jsonAPI(`${client.directory}${IMPORT_MAP_ROUTE}`, entries);
	} catch (error) {
		// a document with no bridge: the modules go unchecked
	}
}

/** the page's import map `text` with its integrity told and its targets routed */
export function routedImportMap(client: DocumentClient, text: string): string {
	noteIntegrity(client, text);
	return rewriteImportMap(text, client.baseURL, client.config);
}
