// The database under the cookie jar (src/server/Cookies.ts). The jar asks
// six things of it, each one request of its own, and keeps nothing between
// them, so the database may as well be somewhere else: with the site pool
// (src/controller/sitePool.ts) every slot's service worker is of another
// origin, and cookies are not a site's own (a page of one site sends
// another's with its requests), so every slot's jar is the host origin's
// one database, asked over a MessagePort. The host's transport worker
// answers (src/transport/jarServer.ts): a thread of the host's origin that
// lives as long as the host's page and is never the thread a proxied page
// spins.

/** what the jar asks of its database; idb's IDBPDatabase answers the same */
export interface JarDB {
	getAllFromIndex(
		store: string,
		index: string,
		key: string,
	): Promise<unknown[]>;
	getAll(store: string): Promise<unknown[]>;
	getAllKeys(store: string): Promise<unknown[]>;
	get(store: string, key: string): Promise<unknown>;
	put(store: string, value: unknown, key?: string): Promise<unknown>;
	delete(store: string, key: string): Promise<void>;
	clear(store: string): Promise<void>;
}

/** the jar's database and its one object store, in the host's origin */
export const JAR_DATABASE = 'stompCookies';
export const JAR_STORE = 'cookies';
/**
 * The sites' permission states (src/server/permissions.ts), asked the same
 * way: a frame's permission is its top's, and the frame may be shown from
 * another slot than its top, so every slot's worker keeps them in the host
 * origin's one database too (keyed out of line: `put` takes the key)
 */
export const PERMISSIONS_DATABASE = 'stompPermissions';
export const PERMISSIONS_STORE = 'states';
/**
 * The devices each site chose (src/server/permissions.ts deviceGrants),
 * asked the same way: the browser keeps a device grant per top-level
 * origin, which is the host's for every slot, so one slot's forget() is
 * every slot's, and only the one store knows whether another site still
 * holds the device (keyed out of line too)
 */
export const DEVICE_GRANTS_DATABASE = 'stompDeviceGrants';
export const DEVICE_GRANTS_STORE = 'grants';
/**
 * The passkeys STomp holds for proxied sites (src/passkeys/authenticator.ts),
 * asked the same way: a credential is the user's, not the slot's, and
 * natively outlives anything short of the user deleting it, so every slot's
 * worker keeps them in the host origin's one database, where the host's
 * worker and its `passkeys` API find every one (keyed in line by `id`, with
 * an index on `rpId`)
 */
export const PASSKEYS_DATABASE = 'stompPasskeys';
export const PASSKEYS_STORE = 'credentials';
/**
 * The hosts each network partition knows to reach over https only
 * (src/server/hsts.ts), asked the same way: a frame may be shown from
 * another slot than its top, and an http URL of such a host must be
 * upgraded whichever slot's worker fetches it (keyed out of line)
 */
export const HSTS_DATABASE = 'stompHsts';
export const HSTS_STORE = 'hosts';

export type JarOp = keyof JarDB;
/** slot worker -> host: one request of the jar */
export interface JarCall {
	jar: number;
	op: JarOp;
	args: unknown[];
}
/** host -> slot worker: its answer */
export interface JarReply {
	jar: number;
	result?: unknown;
	error?: string;
}
/**
 * either way: the jar changed for `domain` ('' for every host). A slot's
 * worker says so after its own write; the host tells every other slot's
 * worker, whose documents drop what they kept of document.cookie.
 */
export interface JarChanged {
	jarChanged: string;
}

interface Pending {
	call: JarCall;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

/** a handshake's port to the host's jar, and whether the page that gave it is still open */
export interface JarPort {
	port: MessagePort;
	/**
	 * whether the document that shook hands is still open (a slot's agent,
	 * in its host's tab): Chrome tells a port nothing when that tab closes
	 */
	alive(): Promise<boolean>;
}

interface BoundPort {
	jar: JarPort;
	ac: AbortController;
}

/** how long a request of the jar may go unanswered before the pages behind the ports are looked at */
export const JAR_CHECK_MS = 500;
/** the most handshakes' ports kept: one for each host page open at once, and some */
const JAR_PORTS_KEPT = 16;
const returnTrue = () => true;
const returnFalse = () => false;

function send(port: MessagePort, message: unknown) {
	try {
		port.postMessage(message);
	} catch {
		// port closed or detached; pending calls retry on a live port
	}
}

/**
 * The host's jar as a slot's worker asks it. A slot's worker serves every
 * page of the host open at once (two tabs of the demo: each has its own
 * agent in the slot, each agent shook hands with its own port), and any
 * one of them reaches the one database. The newest handshake's port is
 * asked: the host's page may reload while this worker lives on, and the
 * port it gave before is then dead with whatever was asked on it, so every
 * request without an answer is asked again on a new port (each is safe to
 * repeat: a read, or a write of a whole record). A newer page may also
 * close before an older one (the second tab of the host, closed): a
 * request that goes unanswered JAR_CHECK_MS is asked again on the newest
 * port whose page is still open, as no new handshake will come.
 */
export class RemoteJar implements JarDB {
	/** the handshakes' ports, oldest first */
	#ports: BoundPort[] = [];
	/** the port asked */
	#current: BoundPort | null = null;
	#next = 0;
	#pending = new Map<number, Pending>();
	#checking: ReturnType<typeof setTimeout> | undefined;
	#inCheck = false;
	/** the jar changed in another slot's worker */
	onChanged?: (domain: string) => void;
	bind(given: JarPort) {
		const { port } = given;
		const ac = new AbortController();
		const bound: BoundPort = { jar: given, ac };
		this.#ports.push(bound);
		if (this.#ports.length > JAR_PORTS_KEPT) {
			const evicted = this.#ports.shift()!;
			try {
				evicted.ac.abort();
			} catch {
				// Ignore abort errors on evicted port.
			}
			try {
				evicted.jar.port.close();
			} catch {
				// evicted port already closed
			}
		}
		this.#current = bound;
		port.addEventListener(
			'message',
			(event) => {
				const data = event.data as JarReply | JarChanged | null;
				if (typeof data !== 'object' || data === null) return;
				if ('jarChanged' in data) {
					this.onChanged?.(String(data.jarChanged));
					return;
				}
				const pending = this.#pending.get(data.jar);
				if (!pending) return;
				this.#pending.delete(data.jar);
				if (!this.#pending.size && this.#checking !== undefined) {
					clearTimeout(this.#checking);
					this.#checking = undefined;
				}
				if (data.error === undefined) pending.resolve(data.result);
				else pending.reject(new Error(data.error));
			},
			{ signal: ac.signal },
		);
		port.start();
		for (const { call } of this.#pending.values()) send(port, call);
	}
	/** tell the other slots' workers the jar changed for `domain` */
	changed(domain: string) {
		if (this.#current)
			send(this.#current.jar.port, {
				jarChanged: domain,
			} satisfies JarChanged);
	}
	#ask(op: JarOp, args: unknown[]): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const call: JarCall = { jar: this.#next++, op, args };
			this.#pending.set(call.jar, { call, resolve, reject });
			if (this.#current) send(this.#current.jar.port, call);
			this.#watch();
		});
	}
	/** look at the pages behind the ports once a request has waited JAR_CHECK_MS */
	#watch() {
		if (this.#checking !== undefined || this.#inCheck) return;
		const asked = this.#next;
		this.#checking = setTimeout(() => {
			this.#checking = undefined;
			void this.#check(asked);
		}, JAR_CHECK_MS);
	}
	/**
	 * Requests asked before `asked` still have no answer: when the page of
	 * the port asked has gone, the newest port whose page is open is asked
	 * from now on, and every request without an answer again on it (none
	 * open: the port asked stays, for a page in the back/forward cache may
	 * come back, and a new handshake asks again anyway)
	 */
	async #check(asked: number) {
		this.#inCheck = true;
		try {
			const oldest = this.#pending.keys().next().value;
			const late = oldest !== undefined && oldest < asked;
			if (late && this.#current) {
				const asking = this.#current;
				if (!(await asking.jar.alive().catch(returnTrue))) {
					const dead: BoundPort[] = [asking];
					let open: BoundPort | null = null;
					const snapshot = this.#ports.slice();
					for (let i = snapshot.length - 1; i >= 0; i--) {
						const other = snapshot[i];
						if (other === asking) continue;
						if (await other.jar.alive().catch(returnFalse)) {
							open = other;
							break;
						}
						dead.push(other);
					}
					if (open && this.#current === asking) {
						for (const stale of dead) {
							const idx = this.#ports.indexOf(stale);
							if (idx !== -1) this.#ports.splice(idx, 1);
							try {
								stale.ac.abort();
							} catch {
								// ignore abort listener error
							}
							try {
								stale.jar.port.close();
							} catch {
								// stale port already closed
							}
						}
						this.#current = open;
						for (const { call } of this.#pending.values())
							send(open.jar.port, call);
					}
				}
			}
		} finally {
			this.#inCheck = false;
			if (this.#pending.size) this.#watch();
		}
	}
	getAllFromIndex(store: string, index: string, key: string) {
		return this.#ask('getAllFromIndex', [store, index, key]) as Promise<
			unknown[]
		>;
	}
	getAll(store: string) {
		return this.#ask('getAll', [store]) as Promise<unknown[]>;
	}
	getAllKeys(store: string) {
		return this.#ask('getAllKeys', [store]) as Promise<unknown[]>;
	}
	get(store: string, key: string) {
		return this.#ask('get', [store, key]);
	}
	put(store: string, value: unknown, key?: string) {
		return this.#ask(
			'put',
			key === undefined ? [store, value] : [store, value, key],
		);
	}
	delete(store: string, key: string) {
		return this.#ask('delete', [store, key]) as Promise<void>;
	}
	clear(store: string) {
		return this.#ask('clear', [store]) as Promise<void>;
	}
}
