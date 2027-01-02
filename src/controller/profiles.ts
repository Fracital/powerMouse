// What a host does with a profile as a whole (src/profile.ts): register
// its service worker, and forget it. Forgetting deletes every store of the
// profile on this origin and ends its service worker, so the next
// controller of the profile starts with none (docs/tor.md "Profiles": the
// demo's Tor mode forgets its profile when the last Tor tab is gone).
import { assetName, type Assets } from '../config';
import {
	checkProfile,
	profileOfName,
	profileOfScript,
	profileScriptURL,
	profileStoreName,
} from '../profile';

/** where this origin keeps the name of a profile's service worker (profileWorker) */
const WORKER_KEY = 'stomp-profile-worker';
const isWorkerName = (name: string): boolean => {
	const len = name.length;
	if (len < 8 || len > 32) return false;
	for (let i = 0; i < len; i++) {
		const c = name.charCodeAt(i);
		if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) return false;
	}
	return true;
};
const STORAGE_AREAS = ['localStorage', 'sessionStorage'] as const;
const RANDOM_BYTES = new Uint8Array(10);
const RESOLVED_NULL = Promise.resolve(null);
const returnTrue = () => true;
const returnFalse = () => false;

/**
 * The query of `profile`'s service worker script: its profile and, for a
 * profile other than the default, a name its forgetting changes. Chrome
 * gives a scope registered again soon after it was unregistered the same
 * registration back, and with it the same running worker, whose memory
 * (the codec key, what it holds of the profile's stores) outlived the
 * forgotten stores. A script of another URL is a worker of its own: the
 * name is kept in the profile's localStorage keys, which forgetProfile
 * deletes, so the profile's next registration installs a new worker.
 */
export function profileWorker(profile: string): string {
	profile = checkProfile(profile);
	if (!profile) return '';
	let name = '';
	try {
		const key = profileStoreName(WORKER_KEY, profile);
		name = localStorage.getItem(key) ?? '';
		if (!isWorkerName(name)) {
			name = randomName();
			localStorage.setItem(key, name);
		}
	} catch {
		// no storage: a worker of its own for every registration
		name ||= randomName();
	}
	return `?profile=${encodeURIComponent(profile)}&worker=${encodeURIComponent(name)}`;
}

const BASE36_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomName(): string {
	crypto.getRandomValues(RANDOM_BYTES);
	let out = '';
	for (let i = 0; i < RANDOM_BYTES.length; i++)
		out += BASE36_ALPHABET[RANDOM_BYTES[i] % 36];
	return out;
}

/** the service worker script of `profile` in `scope` */
export function serviceWorkerScript(
	scope: URL | string,
	assets: Assets | undefined,
	profile: string,
): URL {
	const url = profileScriptURL(
		new URL(assetName(assets, 'serviceWorker'), scope),
		'',
	);
	const query = new URLSearchParams(profileWorker(profile));
	for (const [name, value] of query) url.searchParams.set(name, value);
	return url;
}

/** what forgetProfile found and what it could not delete */
export interface ForgottenProfile {
	/** the service worker registrations unregistered */
	registrations: number;
	databases: number;
	caches: number;
	/** keys of this origin's localStorage and this tab's sessionStorage */
	keys: number;
	/** directories of the origin private file system and the legacy one */
	directories: number;
	/** the names of the stores that are still there (a database still open elsewhere) */
	left: string[];
}

/** how long a deletion waits for a connection elsewhere to let go */
const DELETE_WAIT_MS = 15000;

function deleteDatabase(name: string): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.deleteDatabase(name);
		} catch (error) {
			return resolve(false);
		}
		// a connection that does not close on the deletion's versionchange
		// (a realm of another build) holds it: it completes once that realm
		// goes, which is not waited for past DELETE_WAIT_MS
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			timer = undefined;
			request.onsuccess = null;
			request.onerror = null;
			resolve(ok);
		};
		timer = setTimeout(() => finish(false), DELETE_WAIT_MS);
		request.onsuccess = () => finish(true);
		request.onerror = () => finish(false);
	});
}

/** the legacy file system's root of `type` (0 TEMPORARY, 1 PERSISTENT), or null */
function legacyRoot(type: number): Promise<FileSystemDirectoryEntry | null> {
	const request = (
		globalThis as {
			webkitRequestFileSystem?: (
				type: number,
				size: number,
				ok: (system: FileSystem) => void,
				error: () => void,
			) => void;
		}
	).webkitRequestFileSystem;
	if (typeof request !== 'function') return RESOLVED_NULL;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (root: FileSystemDirectoryEntry | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			timer = undefined;
			resolve(root);
		};
		timer = setTimeout(() => finish(null), DELETE_WAIT_MS);
		try {
			request(
				type,
				0,
				(system) => finish(system.root),
				() => finish(null),
			);
		} catch (error) {
			finish(null);
		}
	});
}

/** remove the directories of `root` whose name ends with the profile's `-<id>` (src/inject/legacyFileSystem.ts) */
async function forgetLegacyDirectories(
	root: FileSystemDirectoryEntry,
	id: string,
): Promise<number> {
	const entries = await new Promise<FileSystemEntry[]>((resolve) => {
		const all: FileSystemEntry[] = [];
		let reader: FileSystemDirectoryReader;
		try {
			reader = root.createReader();
		} catch (error) {
			return resolve(all);
		}
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			timer = undefined;
			resolve(all);
		};
		timer = setTimeout(finish, DELETE_WAIT_MS);
		const next = () => {
			if (settled) return;
			try {
				reader.readEntries((batch) => {
					if (settled) return;
					if (!batch.length) return finish();
					for (let i = 0; i < batch.length; i++) all.push(batch[i]);
					next();
				}, finish);
			} catch (error) {
				finish();
			}
		};
		next();
	});
	const suffix = `-${id}`;
	const removals: Promise<number>[] = [];
	for (const entry of entries)
		if (
			entry.isDirectory &&
			entry.name.startsWith('site-') &&
			entry.name.endsWith(suffix)
		)
			removals.push(
				new Promise<number>((resolve) => {
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | undefined;
					const finish = (count: number) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						timer = undefined;
						resolve(count);
					};
					timer = setTimeout(() => finish(0), DELETE_WAIT_MS);
					try {
						(
							entry as FileSystemDirectoryEntry & {
								removeRecursively(done: () => void, failed: () => void): void;
							}
						).removeRecursively(
							() => finish(1),
							() => finish(0),
						);
					} catch (error) {
						finish(0);
					}
				}),
			);
	let removed = 0;
	for (const count of await Promise.all(removals)) removed += count;
	return removed;
}

/**
 * Delete every store of profile `profile` on this origin (src/profile.ts):
 * its service worker registrations (unregistered first, so no worker of it
 * keeps a cookie or a page in memory for the next controller), its
 * IndexedDB databases and Cache Storage caches (STomp's and those the
 * proxied sites made), its keys of this origin's localStorage and of this
 * tab's sessionStorage, and its directories of the origin private file
 * system and the legacy one. The default profile cannot be forgotten this
 * way, and a profile whose controller is open should not be: its pages'
 * stores go under them. Run it on the origin whose stores they are: the
 * host's page in the same-origin mode, the controller frame's
 * (`RemoteController.forgetProfile`) in the isolated one.
 */
export async function forgetProfile(
	profile: string,
): Promise<ForgottenProfile> {
	const id = checkProfile(profile);
	if (!id) throw new TypeError('The default profile cannot be forgotten');
	const ours = (name: string) => profileOfName(name) === id;
	const result: ForgottenProfile = {
		registrations: 0,
		databases: 0,
		caches: 0,
		keys: 0,
		directories: 0,
		left: [],
	};
	try {
		const matching: ServiceWorkerRegistration[] = [];
		for (const registration of (await navigator.serviceWorker?.getRegistrations()) ??
			[]) {
			const worker =
				registration.active ?? registration.waiting ?? registration.installing;
			let of = '';
			try {
				if (worker) {
					const raw = worker.scriptURL;
					const q = raw.indexOf('?');
					let search = '';
					if (q >= 0) {
						const h = raw.indexOf('#', q);
						search = h >= 0 ? raw.slice(q, h) : raw.slice(q);
					}
					of = profileOfScript(search);
				} else {
					of = '';
				}
			} catch (error) {
				// a worker that names no valid profile is no profile's
			}
			if (of === id) matching.push(registration);
		}
		for (const unregistered of await Promise.all(
			matching.map((r) => r.unregister().catch(returnFalse)),
		))
			if (unregistered) result.registrations++;
	} catch (error) {
		// no service workers here
	}
	try {
		const names: string[] = [];
		for (const info of (await indexedDB.databases?.()) ?? [])
			if (info.name && ours(info.name)) names.push(info.name);
		const deleted = await Promise.all(names.map(deleteDatabase));
		for (let i = 0; i < names.length; i++)
			if (deleted[i]) result.databases++;
			else result.left.push(names[i]);
	} catch (error) {
		// indexedDB.databases() is not available, or storage is blocked
	}
	try {
		const names: string[] = [];
		for (const name of await caches.keys()) if (ours(name)) names.push(name);
		const deleted = await Promise.all(
			names.map((name) => caches.delete(name).catch(returnFalse)),
		);
		for (let i = 0; i < names.length; i++)
			if (deleted[i]) result.caches++;
			else result.left.push(names[i]);
	} catch (error) {
		// Cache Storage is not available, or storage is blocked
	}
	for (const area of STORAGE_AREAS)
		try {
			const storage = globalThis[area];
			const keys: string[] = [];
			for (let i = 0; i < storage.length; i++) {
				const key = storage.key(i);
				if (key !== null && ours(key)) keys.push(key);
			}
			for (const key of keys) storage.removeItem(key);
			result.keys += keys.length;
		} catch (error) {
			// storage is blocked here
		}
	try {
		const root =
			(await navigator.storage.getDirectory()) as FileSystemDirectoryHandle & {
				keys(): AsyncIterable<string>;
			};
		const names: string[] = [];
		for await (const name of root.keys()) {
			let decoded = name;
			try {
				decoded = name.includes('%') ? decodeURIComponent(name) : name;
			} catch (error) {
				// not one of the Partition module's names
			}
			if (ours(decoded)) names.push(name);
		}
		const deleted = await Promise.all(
			names.map((name) =>
				root
					.removeEntry(name, { recursive: true })
					.then(returnTrue, returnFalse),
			),
		);
		for (let i = 0; i < names.length; i++)
			if (deleted[i]) result.directories++;
			else result.left.push(names[i]);
	} catch (error) {
		// no origin private file system here
	}
	for (let type = 0; type <= 1; type++) {
		const root = await legacyRoot(type);
		if (root) result.directories += await forgetLegacyDirectories(root, id);
	}
	return result;
}
