import {
	REWRITE_MODULES,
	REWRITE_PORT,
	REWRITE_WARM_BLOCKER,
} from '../transport/messages';

const FIREFOX_UA_RE = /firefox/i;
const REWRITE_PORT_MSG = { [REWRITE_PORT]: true };
const EMPTY_HELD: string[] = [];

/** rewrite workers when the host does not say: 1 on Firefox (4 GiB SpiderMonkey WASM guard regions) and on low-spec devices (<= 2 cores or <= 2 GB RAM), else half the cores clamped to 2..6 */
export function defaultRewriteWorkers(): number {
	if (typeof navigator !== 'object' || !navigator) return 1;
	const ua = navigator.userAgent || '';
	if (FIREFOX_UA_RE.test(ua)) return 1;
	const cores = navigator.hardwareConcurrency || 2;
	const memory = (navigator as Navigator & { deviceMemory?: number })
		.deviceMemory;
	if (cores <= 2 || (typeof memory === 'number' && memory <= 2)) return 1;
	return Math.min(6, Math.max(2, Math.floor(cores / 2)));
}

/** how long the service worker waits for a rewrite worker's answer before rewriting itself, when the host does not say */
export const DEFAULT_REWRITE_TIMEOUT_MS = 10000;

/**
 * The controller's rewrite workers (dist/rewriteWorker.js,
 * src/rewriteWorker.ts): dedicated Workers that rewrite scripts for the
 * service worker, which cannot start a Worker itself. Each handshake hands
 * the service worker a fresh port to every one still running (a port
 * travels once; a restarted service worker shakes hands again). A worker
 * that fails to start or errors is let go; the service worker rewrites in
 * its own thread whenever no worker answers.
 */
export default class RewriteWorkers {
	#workers: Worker[] = [];
	/** the wasm modules each worker said it holds (src/wasm/thread.ts) */
	#held = new Map<Worker, string[]>();
	constructor(url: URL, size: number, prestarted: Worker[] = []) {
		for (let i = 0; i < size; i++) {
			let worker: Worker;
			if (i < prestarted.length) {
				worker = prestarted[i];
			} else {
				try {
					worker = new Worker(url);
				} catch (error) {
					console.warn('Stomp: a rewrite worker could not start', error);
					break;
				}
			}
			worker.onerror = () => this.#dropWorker(worker);
			worker.onmessageerror = () => this.#dropWorker(worker);
			worker.onmessage = (event) => {
				const held = event.data?.[REWRITE_MODULES];
				if (Array.isArray(held) && this.#workers.indexOf(worker) !== -1)
					this.#held.set(worker, held);
			};
			this.#workers.push(worker);
		}
		for (let i = size; i < prestarted.length; i++) {
			try {
				prestarted[i].terminate();
			} catch {
				// worker already terminated
			}
		}
	}
	#dropWorker(worker: Worker) {
		worker.onerror = null;
		worker.onmessage = null;
		worker.onmessageerror = null;
		try {
			worker.terminate();
		} catch {
			// worker already terminated
		}
		const idx = this.#workers.indexOf(worker);
		if (idx !== -1) this.#workers.splice(idx, 1);
		this.#held.delete(worker);
	}
	/**
	 * The compiled wasm modules, to every worker now (`rewriter: 'wasm'`). A
	 * dedicated worker shares this page's agent cluster, so the compiled
	 * module itself crosses and no worker compiles anything.
	 */
	adopt(modules: Record<string, WebAssembly.Module>) {
		const workers = this.#workers;
		if (!workers.length) return;
		const msg = { [REWRITE_MODULES]: modules };
		for (let i = 0; i < workers.length; i++) {
			try {
				workers[i].postMessage(msg);
			} catch {
				// worker may have terminated or errored
			}
		}
	}
	/**
	 * The blocker's compiled module, to one worker to run on a small engine
	 * (src/blocker/warm.ts): never adopted as one of its modules, the
	 * blocker runs in the service worker alone
	 */
	warmBlocker(module: WebAssembly.Module) {
		const worker = this.#workers[0];
		if (!worker) return;
		try {
			worker.postMessage({ [REWRITE_WARM_BLOCKER]: module });
		} catch {
			// worker may have terminated or errored
		}
	}
	/** the modules each running worker holds, as it last said */
	held(): string[][] {
		const workers = this.#workers;
		const out = new Array<string[]>(workers.length);
		for (let i = 0; i < workers.length; i++)
			out[i] = this.#held.get(workers[i]) ?? EMPTY_HELD;
		return out;
	}
	/** how many workers are running */
	get size(): number {
		return this.#workers.length;
	}
	/**
	 * Hand each running worker one of `ports`, in order (the site pool: a
	 * slot's agent made the channels, its worker holds the other ends)
	 */
	servePorts(ports: MessagePort[]) {
		const workers = this.#workers;
		const count = Math.min(workers.length, ports.length);
		for (let i = 0; i < count; i++) {
			const port = ports[i];
			try {
				workers[i].postMessage(REWRITE_PORT_MSG, [port]);
			} catch {
				try {
					port.close();
				} catch {
					// port already transferred or closed
				}
			}
		}
		for (let i = count; i < ports.length; i++) {
			try {
				ports[i].close();
			} catch {
				// port already closed
			}
		}
	}
	/** a port to each running worker, for the service worker's end of a handshake */
	ports(): MessagePort[] {
		const workers = this.#workers;
		const out: MessagePort[] = [];
		for (let i = 0; i < workers.length; i++) {
			const channel = new MessageChannel();
			try {
				workers[i].postMessage(REWRITE_PORT_MSG, [channel.port1]);
				out.push(channel.port2);
			} catch {
				try {
					channel.port1.close();
				} catch {
					// port1 already transferred or closed
				}
				try {
					channel.port2.close();
				} catch {
					// port2 already closed
				}
			}
		}
		return out;
	}
	/** terminate every rewrite worker in the pool */
	terminate() {
		const workers = this.#workers;
		for (let i = 0; i < workers.length; i++) {
			const worker = workers[i];
			worker.onerror = null;
			worker.onmessage = null;
			worker.onmessageerror = null;
			try {
				worker.terminate();
			} catch {
				// worker already terminated
			}
		}
		workers.length = 0;
		this.#held.clear();
	}
}
