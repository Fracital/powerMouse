import type { IDBPDatabase } from 'idb';
import { openStoreDB } from '../storeDB';
import { PERMISSION_ROUTE } from '../transport/messages';
import type {
	DeviceGrant,
	DeviceKind,
	PermissionDecision,
	PermissionOp,
	PermissionState,
	PermissionStates,
} from '../transport/messages';
import { fastCanonicalHost } from '../urlShape';
import type { HintsDocument } from './clientHints';
import {
	DEVICE_GRANTS_DATABASE,
	DEVICE_GRANTS_STORE,
	PERMISSIONS_DATABASE,
	PERMISSIONS_STORE,
	type JarDB,
} from './jarDB';
import { json } from './Router';
import type Router from './Router';

/**
 * Permissions per proxied site (docs/permissions.md). The browser keeps
 * one permission per origin, and every proxied site is the proxy origin:
 * once the user lets one site use the camera, the browser lets all of them.
 * So the worker keeps each site's own answer (the proxied top's real
 * origin, as Chrome delegates a frame's permission to its top), shows the
 * page that state, and lets a request reach the browser's API only when
 * this site was granted it, or when nothing was decided yet and the
 * browser's own prompt will ask the user (the proxy origin has not decided
 * either). When the proxy origin already holds the permission another
 * site was given, the host asks the user for this site
 * (onPermissionRequest); without a host prompt the request is dismissed.
 * A site's permission is never taken from another's.
 */

/** the permissions a site is asked about, default `prompt`; `push` is notifications' */
export const SIMULATED_PERMISSIONS = [
	'geolocation',
	'camera',
	'microphone',
	'notifications',
	'clipboard-read',
	'midi',
	'persistent-storage',
	'local-fonts',
	'idle-detection',
	'window-management',
	'display-capture',
	'captured-surface-control',
	'local-network-access',
];

export function isSimulatedPermission(name: string): boolean {
	switch (name) {
		case 'geolocation':
		case 'camera':
		case 'microphone':
		case 'notifications':
		case 'clipboard-read':
		case 'midi':
		case 'persistent-storage':
		case 'local-fonts':
		case 'idle-detection':
		case 'window-management':
		case 'display-capture':
		case 'captured-surface-control':
		case 'local-network-access':
			return true;
		default:
			return false;
	}
}

/** the policy-controlled features of a WebAuthn request: creating a credential, asking for an assertion */
export const PASSKEY_FEATURES = [
	'publickey-credentials-create',
	'publickey-credentials-get',
];

let store: Promise<IDBPDatabase | null> | null = null;
const states = new Map<string, PermissionState>();
let loaded: Promise<void> | null = null;
let loadedDone = false;
/**
 * the site pool: a slot's worker keeps the states and the device grants in
 * the host origin's databases, which every slot's worker asks
 * (src/server/jarDB.ts), and reads each one anew: another slot's worker
 * may have changed it
 */
let remote: JarDB | null = null;

/** the site pool: ask the host's databases for the states and the devices, over the jar's port */
export function usePermissionsRemote(db: JarDB) {
	remote = db;
}

function openStore(): Promise<IDBPDatabase | null> {
	if (!store) {
		let pending: Promise<IDBPDatabase | null> | null = null;
		pending = openStoreDB(PERMISSIONS_DATABASE, 1, {
			upgrade: (db) => {
				db.createObjectStore(PERMISSIONS_STORE);
			},
			blocking(_currentVersion, blockedVersion) {
				if (blockedVersion === null && store === pending) store = null;
			},
			terminated() {
				if (store === pending) store = null;
			},
		}).catch(() => {
			if (store === pending) store = null;
			return null;
		});
		store = pending;
	}
	return store;
}

const keyOf = (site: string, name: string) => `${site} ${name}`;

function load(): Promise<void> {
	if (!loaded) {
		let pending: Promise<void> | null = null;
		pending = (async () => {
			try {
				const db = await openStore();
				if (!db) {
					if (loaded === pending) loaded = null;
					return;
				}
				const tx = db.transaction('states', 'readonly');
				const keys = (await tx.store.getAllKeys()) as string[];
				const values = (await tx.store.getAll()) as PermissionState[];
				await tx.done;
				// (a value that is no state is FedCM's: keptValue)
				for (let i = 0; i < keys.length; i++) {
					const key = keys[i];
					if (!states.has(key) && typeof values[i] === 'string')
						states.set(key, values[i]);
				}
				loadedDone = true;
			} catch (error) {
				// no store: this worker's answers only
				if (loaded === pending) loaded = null;
			}
		})();
		loaded = pending;
	}
	return loaded;
}

async function stateOf(site: string, name: string): Promise<PermissionState> {
	const key = keyOf(site, name);
	if (remote) {
		try {
			const kept = await remote.get(PERMISSIONS_STORE, key);
			return kept === 'granted' || kept === 'denied' ? kept : 'prompt';
		} catch (error) {
			// the host's page is gone: what this worker last heard
			return states.get(key) ?? 'prompt';
		}
	}
	if (!loadedDone) await load();
	return states.get(key) ?? 'prompt';
}

async function setState(site: string, name: string, state: PermissionState) {
	if (remote) {
		const key = keyOf(site, name);
		if (state === 'prompt') states.delete(key);
		else states.set(key, state);
		try {
			if (state === 'prompt') await remote.delete(PERMISSIONS_STORE, key);
			else await remote.put(PERMISSIONS_STORE, state, key);
		} catch (error) {
			// kept for this worker's life only
		}
		return;
	}
	if (!loadedDone) await load();
	const key = keyOf(site, name);
	if (state === 'prompt') states.delete(key);
	else states.set(key, state);
	const db = await openStore();
	try {
		if (state === 'prompt') await db?.delete('states', key);
		else await db?.put('states', state, key);
	} catch (error) {
		// kept for this worker's life only
	}
}

/**
 * A value the store keeps under `key` beside the states: what the browser
 * keeps of a site's FedCM sign-ins (src/server/identityStates.ts), which
 * Chrome keeps as permissions too. Read anew each time: another slot's
 * worker, or another of this worker's documents, may have changed it
 */
export async function keptValue(key: string): Promise<unknown> {
	try {
		if (remote) return await remote.get(PERMISSIONS_STORE, key);
		return await (await openStore())?.get(PERMISSIONS_STORE, key);
	} catch (error) {
		return undefined;
	}
}
/** keep `value` under `key` (keptValue); undefined forgets it */
export async function keepValue(key: string, value: unknown): Promise<void> {
	try {
		if (remote)
			await (value === undefined
				? remote.delete(PERMISSIONS_STORE, key)
				: remote.put(PERMISSIONS_STORE, value, key));
		else {
			const db = await openStore();
			await (value === undefined
				? db?.delete(PERMISSIONS_STORE, key)
				: db?.put(PERMISSIONS_STORE, value, key));
		}
	} catch (error) {
		// not kept: the sign-in is remembered by nothing
	}
}

/** what a document reads: its site's states and its own policy */
export async function documentStates(
	site: string,
	doc: HintsDocument | null,
): Promise<PermissionStates> {
	const out: Record<string, PermissionState> = {};
	if (remote) {
		const resolved = await Promise.all(
			SIMULATED_PERMISSIONS.map((name) => stateOf(site, name)),
		);
		for (let i = 0; i < SIMULATED_PERMISSIONS.length; i++)
			out[SIMULATED_PERMISSIONS[i]] = resolved[i];
	} else {
		if (!loadedDone) await load();
		if (!states.size) {
			for (let i = 0; i < SIMULATED_PERMISSIONS.length; i++)
				out[SIMULATED_PERMISSIONS[i]] = 'prompt';
		} else {
			for (let i = 0; i < SIMULATED_PERMISSIONS.length; i++) {
				const name = SIMULATED_PERMISSIONS[i];
				out[name] = states.get(keyOf(site, name)) ?? 'prompt';
			}
		}
	}
	let features: Record<string, boolean> | null = null;
	if (doc) {
		features = {};
		for (const [k, v] of doc.features) features[k] = v;
		// what WebAuthn asks of the policy (the Credentials inject module)
		for (let i = 0; i < PASSKEY_FEATURES.length; i++) {
			const f = PASSKEY_FEATURES[i];
			features[f] = doc.allFeatures.get(f) !== false;
		}
	}
	return {
		site,
		states: out,
		features,
	};
}

// a prompt of the browser's the worker handed a document: the result it
// reports is taken only for that request
const pending = new Map<string, { site: string; name: string; at: number }>();
// a prompt left open longer is taken as dismissed
const PENDING_MS = 2 * 60 * 1000;
const MAX_PENDING = 256;
const TOKEN_BYTES = new Uint8Array(16);
const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const returnNull = () => null;

function token(): string {
	crypto.getRandomValues(TOKEN_BYTES);
	let out = '';
	for (let i = 0; i < TOKEN_BYTES.length; i++) out += HEX_LUT[TOKEN_BYTES[i]];
	return out;
}

const GRANTED_DECISION: PermissionDecision = { decision: 'granted' };
const DENIED_DECISION: PermissionDecision = { decision: 'denied' };
const BLOCKED_DECISION: PermissionDecision = { decision: 'blocked' };
const DISMISSED_DECISION: PermissionDecision = { decision: 'dismissed' };

/** a site's request for `name`, the proxy origin's real state being `real` */
export async function decide(
	site: string,
	name: string,
	real: PermissionState,
	ask: () => Promise<boolean | null>,
): Promise<PermissionDecision> {
	const state = await stateOf(site, name);
	if (state === 'granted') return GRANTED_DECISION;
	if (state === 'denied') return DENIED_DECISION;
	// the browser itself refuses the proxy origin: no prompt can change it
	if (real === 'denied') return BLOCKED_DECISION;
	if (real === 'prompt') {
		const now = performance.now();
		// the browser shows one prompt for the proxy origin: two sites asking
		// at once would both get the one answer the user gave the first
		let conflict = false;
		for (const [key, entry] of pending) {
			if (now - entry.at > PENDING_MS) pending.delete(key);
			else if (entry.name === name && entry.site !== site) conflict = true;
		}
		if (conflict) return DISMISSED_DECISION;
		const id = token();
		if (pending.size >= MAX_PENDING) {
			let drop = Math.max(1, MAX_PENDING >> 3);
			for (const oldest of pending.keys()) {
				pending.delete(oldest);
				if (--drop === 0) break;
			}
		}
		pending.set(id, { site, name, at: now });
		return { decision: 'browser', token: id };
	}
	// the proxy origin holds the permission, another site's answer: only
	// the user may say this site gets it too
	const answer = await ask().catch(returnNull);
	if (answer === null) return DISMISSED_DECISION;
	await setState(site, name, answer ? 'granted' : 'denied');
	return answer ? GRANTED_DECISION : DENIED_DECISION;
}

/** how the browser's prompt for a `browser` decision ended */
export async function settle(
	site: string,
	name: string,
	id: string,
	state: PermissionState,
) {
	const entry = pending.get(id);
	if (!entry || entry.site !== site || entry.name !== name) return;
	pending.delete(id);
	if (state !== 'prompt') await setState(site, name, state);
}

/**
 * The device ids a proxied origin reads are the browser's, hashed with the
 * origin's salt (the Permissions inject module): the same for the origin
 * in every document and under any top-level site, as Chrome's are, never
 * another origin's. The salt goes when the cookies of the origin's host
 * are cleared (cookies.clear), as Chrome's does with a site's cookies; an
 * opaque origin has a new one every time.
 */
let saltStore: Promise<IDBPDatabase | null> | null = null;
const salts = new Map<string, Promise<string>>();
const MAX_SALTS = 512;

function openSalts(): Promise<IDBPDatabase | null> {
	if (!saltStore) {
		let pending: Promise<IDBPDatabase | null> | null = null;
		pending = openStoreDB('stompDeviceIds', 1, {
			upgrade: (db) => {
				db.createObjectStore('salts');
			},
			blocking(_currentVersion, blockedVersion) {
				if (blockedVersion === null && saltStore === pending) saltStore = null;
			},
			terminated() {
				if (saltStore === pending) saltStore = null;
			},
		}).catch(() => {
			if (saltStore === pending) saltStore = null;
			return null;
		});
		saltStore = pending;
	}
	return saltStore;
}

export function deviceSalt(origin: string): Promise<string> {
	if (origin === 'null') return Promise.resolve(token() + token());
	let salt = salts.get(origin);
	if (salt) {
		salts.delete(origin);
		salts.set(origin, salt);
		return salt;
	}
	salt = (async () => {
		const db = await openSalts();
		try {
			const kept: unknown = await db?.get('salts', origin);
			if (typeof kept === 'string') return kept;
		} catch (error) {
			// no store: this worker's salt only
		}
		const made = token() + token();
		try {
			await db?.put('salts', made, origin);
		} catch (error) {
			// kept for this worker's life only
		}
		return made;
	})();
	if (salts.size >= MAX_SALTS) {
		let drop = Math.max(1, MAX_SALTS >> 3);
		for (const oldest of salts.keys()) {
			salts.delete(oldest);
			if (--drop === 0) break;
		}
	}
	salts.set(origin, salt);
	return salt;
}

/** forget the ids of every origin of `host` (of every origin without one): their next documents read new ones */
export async function forgetDeviceIds(host?: string) {
	if (host === undefined) {
		salts.clear();
		try {
			await (await openSalts())?.clear('salts');
		} catch (error) {
			// nothing was kept
		}
		return;
	}
	const hosted = (origin: string) => {
		const h = fastCanonicalHost(origin);
		if (h !== null) return h === host;
		if (!origin || origin.indexOf(':') === -1) return false;
		try {
			return new URL(origin).hostname === host;
		} catch (error) {
			return false;
		}
	};
	for (const origin of salts.keys()) if (hosted(origin)) salts.delete(origin);
	const db = await openSalts();
	try {
		for (const origin of ((await db?.getAllKeys('salts')) ?? []) as string[])
			if (hosted(origin)) await db?.delete('salts', origin);
	} catch (error) {
		// nothing was kept
	}
}

/**
 * The devices each site chose in the browser's chooser (WebUSB, WebHID,
 * Web Serial, Web Bluetooth). The browser keeps a device grant per origin,
 * and every proxied site is the proxy origin: what one site was granted,
 * every site's getDevices() listed, and a site's forget() revoked it for
 * all of them. So the worker keeps each site's own (by the proxied top's
 * real origin, as the permissions above), and a page lists only what its
 * site chose. A device is known by a key the inject makes of what the
 * browser shows of it (a Bluetooth device's id, the others' identifying
 * fields), and a Bluetooth device keeps the services the site named.
 * With the site pool they are the host origin's one store (asked over the
 * jar's port): Chrome keeps the browser's grant for the top-level origin,
 * the host's for every slot.
 */
export const DEVICE_KINDS: readonly DeviceKind[] = [
	'usb',
	'hid',
	'serial',
	'bluetooth',
];

function isDeviceKind(kind: unknown): kind is DeviceKind {
	return (
		kind === 'usb' || kind === 'hid' || kind === 'serial' || kind === 'bluetooth'
	);
}
let grantStore: Promise<IDBPDatabase | null> | null = null;
let grantsLoaded: Promise<void> | null = null;
const grants = new Map<string, string[]>();
const grantKey = (site: string, kind: DeviceKind, key: string) =>
	`${site} ${kind} ${key}`;

function openGrants(): Promise<IDBPDatabase | null> {
	grantStore ??= openStoreDB(DEVICE_GRANTS_DATABASE, 1, {
		upgrade: (db) => {
			db.createObjectStore(DEVICE_GRANTS_STORE);
		},
	}).catch(() => null);
	return grantStore;
}

function loadGrants(): Promise<void> {
	grantsLoaded ??= (async () => {
		const db = await openGrants();
		if (!db) return;
		try {
			const tx = db.transaction(DEVICE_GRANTS_STORE, 'readonly');
			const keys = (await tx.store.getAllKeys()) as string[];
			const values = (await tx.store.getAll()) as string[][];
			await tx.done;
			for (let i = 0; i < keys.length; i++) {
				const key = keys[i];
				if (!grants.has(key))
					grants.set(key, Array.isArray(values[i]) ? values[i] : []);
			}
		} catch (error) {
			// no store: this worker's grants only
		}
	})();
	return grantsLoaded;
}

/**
 * the site pool: the grants' keys in the host's store, null when its page
 * is gone (what this worker last heard then)
 */
async function remoteGrantKeys(db: JarDB): Promise<string[] | null> {
	try {
		const keys = await db.getAllKeys(DEVICE_GRANTS_STORE);
		return keys.filter((key): key is string => typeof key === 'string');
	} catch (error) {
		return null;
	}
}

/** the site pool: the services the host's store keeps for `id`, null when its page is gone */
async function remoteServices(db: JarDB, id: string): Promise<string[] | null> {
	try {
		const services = await db.get(DEVICE_GRANTS_STORE, id);
		return Array.isArray(services) ? services : [];
	} catch (error) {
		return null;
	}
}

/** the devices of `kind` `site` was granted */
export async function deviceGrants(
	site: string,
	kind: DeviceKind,
): Promise<DeviceGrant[]> {
	const prefix = grantKey(site, kind, '');
	const out: DeviceGrant[] = [];
	const keys = remote ? await remoteGrantKeys(remote) : null;
	if (remote && keys) {
		const matched: string[] = [];
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			if (key.startsWith(prefix)) matched.push(key);
		}
		if (!matched.length) return out;
		const db = remote;
		const resolved = await Promise.all(
			matched.map((key) => remoteServices(db, key)),
		);
		for (let i = 0; i < matched.length; i++) {
			const key = matched[i];
			out.push({
				key: key.slice(prefix.length),
				services: resolved[i] ?? grants.get(key) ?? [],
			});
		}
		return out;
	}
	if (!remote) await loadGrants();
	for (const [key, services] of grants)
		if (key.startsWith(prefix))
			out.push({ key: key.slice(prefix.length), services });
	return out;
}

/** `site` chose `key`: kept, with the services it named added to the ones it had */
export async function grantDevice(
	site: string,
	kind: DeviceKind,
	key: string,
	services: string[] = [],
) {
	if (!key || key.length > 1024) return;
	const id = grantKey(site, kind, key);
	let had: string[] | undefined;
	if (remote) had = (await remoteServices(remote, id)) ?? grants.get(id);
	else {
		await loadGrants();
		had = grants.get(id);
	}
	const kept = had?.length ? new Set(had) : new Set<string>();
	const limit = Math.min(services.length, 256);
	for (let i = 0; i < limit; i++) {
		const service = services[i];
		if (typeof service === 'string' && service.length <= 64) kept.add(service);
	}
	const value = [...kept];
	grants.set(id, value);
	try {
		if (remote) await remote.put(DEVICE_GRANTS_STORE, value, id);
		else await (await openGrants())?.put(DEVICE_GRANTS_STORE, value, id);
	} catch (error) {
		// kept for this worker's life only
	}
}

/**
 * `site` forgets `key`; whether another site still holds it (with the site
 * pool, a site of any slot: the browser's grant is the host's for all)
 */
export async function forgetDevice(
	site: string,
	kind: DeviceKind,
	key: string,
): Promise<boolean> {
	if (!remote) await loadGrants();
	const id = grantKey(site, kind, key);
	grants.delete(id);
	try {
		if (remote) await remote.delete(DEVICE_GRANTS_STORE, id);
		else await (await openGrants())?.delete(DEVICE_GRANTS_STORE, id);
	} catch (error) {
		// gone for this worker's life only
	}
	const suffix = ` ${kind} ${key}`;
	const keys = remote ? await remoteGrantKeys(remote) : null;
	for (const other of keys ?? grants.keys())
		if (other.endsWith(suffix)) return true;
	return false;
}

/** a document's (or a worker's) device op for `site`; null for one that is not */
export function deviceOp(
	site: string,
	message: PermissionOp,
): Promise<DeviceGrant[] | boolean> | null {
	if (
		(message.op !== 'devices' &&
			message.op !== 'grant' &&
			message.op !== 'forget') ||
		!isDeviceKind(message.kind)
	)
		return null;
	if (message.op === 'devices') return deviceGrants(site, message.kind);
	const key = String(message.key);
	if (message.op === 'forget') return forgetDevice(site, message.kind, key);
	return grantDevice(
		site,
		message.kind,
		key,
		Array.isArray(message.services) ? message.services : [],
	).then(() => true);
}

/**
 * A worker's questions (messages.ts PERMISSION_ROUTE): only a worker
 * client of this origin asks, and only what it may read (its site's
 * states and devices) or forget of its own site. The site is the one its
 * route named its realm by, as its storage and cookies are: `siteOf`
 * reads it from the worker's routed URL, and a claim that is not that
 * site is refused (a blob: or data: worker's URL names none: its claim,
 * which its bootstrap was given, stands).
 */
const PERMISSION_ROUTE_RE = new RegExp(`^/${PERMISSION_ROUTE}$`);
const refused = () => json(403, null);

export function registerPermissionRoute(
	router: Router,
	siteOf: (url: string) => string | null,
) {
	router.routes.set(PERMISSION_ROUTE_RE, async (request, _url, context) => {
		if (
			request.method !== 'POST' ||
			!context?.clientId ||
			typeof clients === 'undefined'
		)
			return refused();
		const found = await clients.get(context.clientId);
		if (!found || (found.type !== 'worker' && found.type !== 'sharedworker'))
			return refused();
		let body: PermissionOp & { site?: unknown };
		let site: string;
		try {
			const text = await request.text();
			if (text.length > 4096) return refused();
			body = JSON.parse(text);
			if (!body || typeof body !== 'object' || Array.isArray(body))
				return refused();
			site = String(body.site);
			if (!site || site.indexOf(':') === -1) return refused();
			const url = new URL(site);
			if (
				(url.protocol !== 'http:' && url.protocol !== 'https:') ||
				url.origin !== site
			)
				return refused();
			const routed = siteOf(found.url);
			if (routed !== null && routed !== site) return refused();
		} catch (error) {
			return refused();
		}
		if (body.op === 'states')
			return json(200, await documentStates(site, null));
		if (body.op === 'devices' || body.op === 'forget')
			return json(200, await deviceOp(site, body));
		return refused();
	});
}
