import { registrableDomain, type PublicSuffix } from '../partition';
import {
	LEGACY_FS_CLEAR,
	type LegacyFileSystemClear,
} from '../transport/messages';
import type Cookies from './Cookies';
import { forgetAuthorizations } from './httpAuth';
import { serviceWorkers } from './serviceWorkers';
import { clearStorageKey, type StorageHosts } from './Storage';

const WS_CHAR_RE = /\s/;
const isWsAt = (text: string, i: number) => {
	const c = text.charCodeAt(i);
	return (
		c === 32 || (c >= 9 && c <= 13) || (c > 127 && WS_CHAR_RE.test(text[i]))
	);
};
const ignore = () => {};

/**
 * The types a Clear-Site-Data header names: its quoted strings, as Chrome
 * reads them (measured: an unquoted `cookies` clears nothing)
 */
export function siteDataTypes(header: string | null): Set<string> {
	const types = new Set<string>();
	if (!header) return types;
	const len = header.length;
	let pos = 0;
	while (pos <= len) {
		const comma = header.indexOf(',', pos);
		const end = comma === -1 ? len : comma;
		let a = pos;
		let b = end;
		while (a < b && isWsAt(header, a)) a++;
		while (b > a && isWsAt(header, b - 1)) b--;
		if (
			b - a >= 2 &&
			header.charCodeAt(a) === 34 &&
			header.charCodeAt(b - 1) === 34 &&
			header.indexOf('"', a + 1) === b - 1
		) {
			types.add(header.slice(a + 1, b - 1));
		}
		if (comma === -1) break;
		pos = comma + 1;
	}
	return types;
}

/**
 * What a Clear-Site-Data answer of `url` (a potentially trustworthy origin)
 * drops besides the caches (cache.ts clearsCache), for its site alone: the
 * browser would wipe every proxied site's state and STomp's own, so it never
 * gets the header (filterHeaders). "cookies": the jar's cookies of the
 * site, unpartitioned or in the context's partition (`partitionKey`), and
 * what the site's HTTP authentication answered (as Chrome clears its auth
 * cache, measured in Chrome 159: of that site alone);
 * "storage": what the storage key of the context (`url`'s origin and its
 * `partition`) keeps, and its emulated service workers. "*" is both.
 * "executionContexts" does nothing natively (measured, Chrome 157).
 */
export async function clearSiteData(
	types: Set<string>,
	url: URL,
	partition: string,
	partitionKey: string | undefined,
	cookies: Cookies,
	storage: StorageHosts | undefined,
	publicSuffix: PublicSuffix,
): Promise<void> {
	const all = types.has('*');
	const tasks: Promise<unknown>[] = [];
	if (all || types.has('cookies')) {
		tasks.push(cookies.clearSite(url, partitionKey).catch(ignore));
		const site = registrableDomain(url.hostname, publicSuffix);
		const dotSite = `.${site}`;
		forgetAuthorizations((host) => host === site || host.endsWith(dotSite));
	}
	if (all || types.has('storage')) {
		const key = `${url.origin}${partition}`;
		if (storage) tasks.push(clearStorageKey(key, storage).catch(ignore));
		tasks.push(clearLegacyFileSystem(key).catch(ignore));
		tasks.push(serviceWorkers.unregisterAll(key).catch(ignore));
	}
	if (tasks.length) await Promise.all(tasks);
}

declare const clients: Clients | undefined;

/** how long the answer waits for a window to drop the legacy file system */
const LEGACY_FS_WAIT_MS = 1500;
const MATCH_WINDOWS_OPTIONS: ClientQueryOptions = {
	type: 'window',
	includeUncontrolled: true,
};
/** the drops a window has not answered yet, by id */
const legacyDrops = new Map<string, () => void>();

/**
 * Clear-Site-Data "storage" drops the origin's legacy sandboxed file system
 * too (measured, Chrome 157). STomp keeps each storage key's in a directory
 * of the proxy origin's (src/inject/legacyFileSystem.ts), which only a
 * window or a worker can reach: every window is asked, and the answer waits
 * for the first that dropped it, at most LEGACY_FS_WAIT_MS (with no
 * injected window to ask, the directory stays)
 */
async function clearLegacyFileSystem(key: string): Promise<void> {
	if (typeof clients === 'undefined') return;
	let windows: readonly Client[];
	try {
		windows = await clients.matchAll(MATCH_WINDOWS_OPTIONS);
	} catch (error) {
		return;
	}
	if (!windows.length) return;
	const id = crypto.randomUUID();
	const message: LegacyFileSystemClear = { key, id };
	const payload = { [LEGACY_FS_CLEAR]: message };
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			legacyDrops.delete(id);
			resolve();
		}, LEGACY_FS_WAIT_MS);
		legacyDrops.set(id, () => {
			clearTimeout(timer);
			legacyDrops.delete(id);
			resolve();
		});
		let sent = 0;
		for (const window of windows)
			try {
				window.postMessage(payload);
				sent++;
			} catch (error) {
				// a window that went away
			}
		if (!sent) {
			clearTimeout(timer);
			legacyDrops.delete(id);
			resolve();
		}
	});
}

/** a window dropped what a LEGACY_FS_CLEAR asked (its id) */
export function legacyFileSystemCleared(id: unknown) {
	if (typeof id === 'string') legacyDrops.get(id)?.();
}
