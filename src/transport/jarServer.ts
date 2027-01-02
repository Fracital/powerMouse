// The host's end of the site pool's one cookie jar (src/server/jarDB.ts):
// answers every slot's service worker from the host origin's own jar
// database, the one the host's service worker opened and keeps (so the
// host's cookies API reads and clears what the slots wrote). Runs in the
// transport worker, or in the host's page when the transport lives there.
import { storeName as profileName } from '../profile';
import {
	DEVICE_GRANTS_DATABASE,
	DEVICE_GRANTS_STORE,
	HSTS_DATABASE,
	HSTS_STORE,
	JAR_DATABASE,
	JAR_STORE,
	PASSKEYS_DATABASE,
	PASSKEYS_STORE,
	PERMISSIONS_DATABASE,
	PERMISSIONS_STORE,
	type JarCall,
	type JarChanged,
	type JarReply,
} from '../server/jarDB';
import { JAR_WRITES } from './messages';

let opened: Promise<IDBDatabase> | undefined;

/**
 * The jar's database as the host's service worker made it: opened without
 * a version, so this never makes or upgrades it (the first slot is served
 * only after the host's worker answered a handshake, which opens the jar),
 * and closed for whoever does upgrade it.
 */
function database(): Promise<IDBDatabase> {
	if (opened) return opened;
	const promise = new Promise<IDBDatabase>((resolve, reject) => {
		if (typeof indexedDB === 'undefined') {
			reject(new Error('indexedDB is unavailable'));
			return;
		}
		const request = indexedDB.open(profileName(JAR_DATABASE));
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			const db = request.result;
			db.onversionchange = () => {
				db.close();
				if (opened === promise) opened = undefined;
			};
			db.onclose = () => {
				if (opened === promise) opened = undefined;
			};
			if (db.objectStoreNames.contains(JAR_STORE)) resolve(db);
			else {
				db.close();
				reject(new Error('the cookie jar is not there yet'));
			}
		};
	});
	opened = promise;
	promise.catch(() => {
		if (opened === promise) opened = undefined;
	});
	return promise;
}

const keptOpen = new Map<string, Promise<IDBDatabase>>();

/**
 * A store the host's service worker keeps, by its database: the sites'
 * permission states and the devices they chose, out of line
 * (src/server/permissions.ts), the partitions' HSTS hosts, out of line
 * (src/server/hsts.ts), and the passkeys, in line
 * (src/passkeys/authenticator.ts), whose version and store this makes when
 * the host's worker has not yet
 */
function keptDatabase(name: string, storeName: string): Promise<IDBDatabase> {
	const existing = keptOpen.get(name);
	if (existing) return existing;
	const promise = new Promise<IDBDatabase>((resolve, reject) => {
		if (typeof indexedDB === 'undefined') {
			reject(new Error('indexedDB is unavailable'));
			return;
		}
		const request = indexedDB.open(profileName(name), 1);
		request.onupgradeneeded = () => {
			if (request.result.objectStoreNames.contains(storeName)) return;
			if (storeName === PASSKEYS_STORE)
				request.result
					.createObjectStore(storeName, { keyPath: 'id' })
					.createIndex('rpId', 'rpId');
			else request.result.createObjectStore(storeName);
		};
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			const db = request.result;
			db.onversionchange = () => {
				db.close();
				if (keptOpen.get(name) === promise) keptOpen.delete(name);
			};
			db.onclose = () => {
				if (keptOpen.get(name) === promise) keptOpen.delete(name);
			};
			resolve(db);
		};
	});
	keptOpen.set(name, promise);
	promise.catch(() => {
		if (keptOpen.get(name) === promise) keptOpen.delete(name);
	});
	return promise;
}

/** the stores kept besides the jar, by store, and their databases */
function keptDatabaseOf(store: string): string | undefined {
	switch (store) {
		case PERMISSIONS_STORE:
			return PERMISSIONS_DATABASE;
		case DEVICE_GRANTS_STORE:
			return DEVICE_GRANTS_DATABASE;
		case PASSKEYS_STORE:
			return PASSKEYS_DATABASE;
		case HSTS_STORE:
			return HSTS_DATABASE;
		default:
			return undefined;
	}
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

const CLOSING_RE = /closing|closed|not open|terminated/i;

function isClosingError(error: unknown): boolean {
	if (!error) return false;
	const name =
		typeof error === 'object' && error !== null
			? String((error as { name?: unknown }).name ?? '')
			: '';
	if (name === 'InvalidStateError') return true;
	const message =
		error instanceof Error
			? error.message
			: typeof error === 'object' && error !== null
				? String((error as { message?: unknown }).message ?? error)
				: String(error);
	return CLOSING_RE.test(message);
}

function runJarOp(
	db: IDBDatabase,
	kept: boolean,
	name: string,
	{ op, args }: JarCall,
): Promise<unknown> {
	const write = op === 'put' || op === 'delete' || op === 'clear';
	const store = db
		.transaction(name, write ? 'readwrite' : 'readonly')
		.objectStore(name);
	switch (op) {
		case 'getAllFromIndex':
			return settled(
				store.index(String(args[1])).getAll(args[2] as IDBValidKey),
			);
		case 'getAll':
			return settled(store.getAll());
		case 'getAllKeys':
			return settled(store.getAllKeys());
		case 'get':
			return settled(store.get(args[1] as IDBValidKey));
		case 'put':
			return settled(
				kept && name !== PASSKEYS_STORE
					? store.put(args[1], String(args[2]))
					: store.put(args[1]),
			);
		case 'delete':
			return settled(store.delete(args[1] as IDBValidKey));
		case 'clear':
			return settled(store.clear());
		default:
			return Promise.reject(new Error(`not a jar request: ${String(op)}`));
	}
}

async function answer(call: JarCall): Promise<unknown> {
	const rawStore = String(call.args[0]);
	const keptDb = keptDatabaseOf(rawStore);
	const kept = keptDb !== undefined;
	const name = kept ? rawStore : JAR_STORE;
	const db = await (kept ? keptDatabase(keptDb, name) : database());
	try {
		return await runJarOp(db, kept, name, call);
	} catch (error) {
		if (!isClosingError(error)) throw error;
		if (kept) {
			keptOpen.delete(keptDb);
		} else {
			opened = undefined;
		}
		try {
			db.close();
		} catch {
			// Ignore close errors on already-closing connections.
		}
		const fresh = await (kept ? keptDatabase(keptDb, name) : database());
		return await runJarOp(fresh, kept, name, call);
	}
}

let writes: BroadcastChannel | null | undefined;
/**
 * a slot's write of the jar is done: a service worker of the host's origin
 * that keeps what it read of the jar forgets it (KeptJar,
 * src/server/Cookies.ts)
 */
function wrote({ op, args }: JarCall) {
	if (op !== 'put' && op !== 'delete' && op !== 'clear') return;
	if (keptDatabaseOf(String(args[0])) !== undefined) return;
	if (typeof BroadcastChannel === 'undefined') return;
	try {
		writes ??= new BroadcastChannel(profileName(JAR_WRITES));
		writes.postMessage(null);
	} catch {
		writes = null;
	}
}

/** the ports of the slots' workers, newest last (a stopped worker's port is never heard of again) */
const ports: MessagePort[] = [];
const MAX_PORTS = 64;

/** tell every slot's worker but `except` that the jar changed for `domain` */
export function jarChanged(domain: string, except?: MessagePort) {
	if (!ports.length) return;
	const msg: JarChanged = { jarChanged: domain };
	for (let i = ports.length - 1; i >= 0; i--) {
		const port = ports[i];
		if (port === except) continue;
		try {
			port.postMessage(msg);
		} catch {
			ports.splice(i, 1);
			try {
				port.close();
			} catch {
				// port already closed
			}
		}
	}
}

/** answer a slot's worker on `port` */
export function serveJar(port: MessagePort) {
	ports.push(port);
	if (ports.length > MAX_PORTS) ports.shift()!.close();
	port.addEventListener('message', (event) => {
		const data = event.data as JarCall | JarChanged | null;
		if (typeof data !== 'object' || data === null) return;
		if ('jarChanged' in data) {
			jarChanged(String(data.jarChanged), port);
			return;
		}
		answer(data).then(
			(result) => {
				wrote(data);
				try {
					port.postMessage({ jar: data.jar, result } satisfies JarReply);
				} catch {
					// worker port closed mid-call
				}
			},
			(error) => {
				wrote(data);
				try {
					port.postMessage({
						jar: data.jar,
						error: String(error),
					} satisfies JarReply);
				} catch {
					// worker port closed mid-call
				}
			},
		);
	});
	port.start();
}
