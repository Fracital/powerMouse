// The service worker's side of the controller's rewrite workers: a port to
// each, a script sent to the one with the least in hand. A rewrite comes
// back from a worker or not at all: null tells the caller to make it
// itself, which it does whenever no worker is ready (the controller started
// none, a worker has not started yet or failed to load, its port closed
// with the page or a crash) or the worker took longer than the timeout. A
// port that closed or timed out is not used again.
import type { Config } from '../config';
import type { PackedRewrite } from '../prewrite';
import {
	RewrittenBy,
	SCRIPT_FILE,
	ScriptSource,
	ScriptType,
} from '../rewriteJS';
import {
	REWRITE_READY,
	REWRITE_RPC,
	RewriteBound,
	type EngineBuild,
	type RewriteBytesLazy,
	type RewriteBytesRequest,
	type RewriteCSSRequest,
	type RewriteRequest,
} from '../rewriteMessages';
import { routeScopeList } from '../routeURL';
import type StompURL from '../StompURL';
import { RpcHelper } from '../transport/rpc';
import type { BodyBytes } from './bodyBytes';

interface Member {
	rpc: RpcHelper<Record<string, never>, RewriteBound>;
	port: MessagePort;
	ac: AbortController;
	/** rewrites sent and not yet answered */
	busy: number;
	/** the characters of script those rewrites hold */
	load: number;
	alive: boolean;
	/** the worker said it serves this port (REWRITE_READY): until then nothing is sent */
	ready: boolean;
}

/** how long the blocker's engine may take in a worker before the service worker compiles it itself */
const ENGINE_BUILD_WAIT_MS = 60_000;
const INLINE_FALLBACK_MAX_BYTES = 64 * 1024;
const APART_SOURCE: ScriptSource = { apart: true };
const HANDLER_SOURCE: ScriptSource = { apart: true, text: null };
const ignore = () => {};
const RESOLVED_TRUE = Promise.resolve(true);
const RESOLVED_FALSE = Promise.resolve(false);
const RESOLVED_NULL = Promise.resolve(null);

export class RewritePool {
	#members: Member[];
	#timeout: number;
	constructor(ports: MessagePort[], timeout: number) {
		this.#timeout = timeout;
		this.#members = ports.map((port) => {
			const ac = new AbortController();
			const member: Member = {
				port,
				ac,
				busy: 0,
				load: 0,
				alive: true,
				ready: false,
				rpc: new RpcHelper<Record<string, never>, RewriteBound>(
					{},
					REWRITE_RPC,
					(data, transfer) => port.postMessage(data, transfer),
				),
			};
			port.addEventListener(
				'message',
				(event) => {
					if (event.data?.[REWRITE_READY] === true) {
						if (!member.alive || member.ready) return;
						member.ready = true;
						this.#settleReadyWaiters(true);
						this.#wakeNext();
					} else member.rpc.receive(event.data);
				},
				{ signal: ac.signal },
			);
			// the worker (or the page that started it) is gone: what it had in
			// hand fails at once, and nothing more is sent
			port.addEventListener('close', () => this.#drop(member, 'closed'), {
				signal: ac.signal,
			});
			port.start();
			return member;
		});
	}
	/** whether any worker can take a script now */
	get live(): boolean {
		return this.#hasAlive();
	}
	/** callers waiting for the first worker to report REWRITE_READY */
	#readyWaiters = new Set<(ready: boolean) => void>();
	#settleReadyWaiters(ready: boolean) {
		if (!this.#readyWaiters.size) return;
		for (const finish of this.#readyWaiters) finish(ready);
	}
	/**
	 * Wait up to `ms` for the first worker to report REWRITE_READY. Resolves
	 * `true` immediately when a worker is already live, `false` immediately when
	 * no member is alive, or `false` if the timeout elapses or the last alive
	 * member drops first.
	 */
	waitReady(ms = 250): Promise<boolean> {
		if (this.live) return RESOLVED_TRUE;
		if (ms <= 0 || !this.#hasAnyAlive()) return RESOLVED_FALSE;
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (ready: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.#readyWaiters.delete(finish);
				resolve(ready);
			};
			const timer = setTimeout(() => finish(false), ms);
			this.#readyWaiters.add(finish);
		});
	}
	#drop(member: Member, reason: string) {
		if (!member.alive) return;
		member.alive = false;
		try {
			member.ac.abort();
		} catch {
			// ignore abort listener error
		}
		try {
			member.rpc.abort(`rewrite worker ${reason}`);
		} catch {
			// rpc already aborted
		}
		try {
			member.port.close();
		} catch {
			// port already closed
		}
		if (this.#readyWaiters.size && !this.#hasAnyAlive())
			this.#settleReadyWaiters(false);
		if (this.#queue.length && !this.#hasAlive()) this.#drainQueue();
	}
	/** queued jobs when all workers are busy, dispatched Shortest-Job-First */
	#queue: { size: number; wake: () => void }[] = [];
	#drainQueue() {
		const queued = this.#queue;
		this.#queue = [];
		for (let i = 0; i < queued.length; i++) queued[i].wake();
	}
	/** let every worker go (the controller was replaced or closed) */
	close() {
		for (let i = 0; i < this.#members.length; i++)
			this.#drop(this.#members[i], 'released');
		this.#settleReadyWaiters(false);
		this.#drainQueue();
	}
	/**
	 * The worker with the least script in hand, then the fewest scripts: a
	 * count alone sent two of a split bundle's 2.5 MB parts to one worker
	 * while another had two small ones
	 */
	#pick(): Member | undefined {
		let member: Member | undefined;
		for (let i = 0; i < this.#members.length; i++) {
			const candidate = this.#members[i];
			if (
				candidate.alive &&
				candidate.ready &&
				(!member ||
					candidate.load < member.load ||
					(candidate.load === member.load && candidate.busy < member.busy))
			)
				member = candidate;
		}
		return member;
	}
	/** an idle worker, or undefined when every alive ready worker is busy */
	#pickIdle(): Member | undefined {
		for (let i = 0; i < this.#members.length; i++) {
			const candidate = this.#members[i];
			if (candidate.alive && candidate.ready && candidate.busy === 0)
				return candidate;
		}
		return undefined;
	}
	/** whether at least one alive, ready worker exists in the pool */
	#hasAlive(): boolean {
		for (let i = 0; i < this.#members.length; i++) {
			const candidate = this.#members[i];
			if (candidate.alive && candidate.ready) return true;
		}
		return false;
	}
	/** whether at least one alive worker exists in the pool (ready or still starting) */
	#hasAnyAlive(): boolean {
		for (let i = 0; i < this.#members.length; i++)
			if (this.#members[i].alive) return true;
		return false;
	}
	#wakeNext() {
		if (!this.#queue.length) return;
		// Shortest-Job-First so tiny 1 KB scripts never stall behind 2 MB bundles
		let best = 0;
		for (let i = 1; i < this.#queue.length; i++)
			if (this.#queue[i].size < this.#queue[best].size) best = i;
		const next = this.#queue[best];
		const last = this.#queue.length - 1;
		if (best !== last) this.#queue[best] = this.#queue[last];
		this.#queue.length = last;
		next.wake();
	}
	/**
	 * a call to a worker (external script `rewriteBytes` jobs queue
	 * Shortest-Job-First when all workers are busy, with tiny <= 64 KB scripts
	 * falling back immediately to the SW thread; inline prewrite jobs pipeline
	 * directly to the least-loaded worker), null when none answered in time; a
	 * worker that took longer than the rewrite timeout is let go, unless `wait`
	 * gives the call its own
	 */
	async #call<K extends keyof RewriteBound>(
		method: K,
		request: RewriteBound[K][0],
		size: number,
		wait?: number,
		transfer?: Transferable[],
	): Promise<RewriteBound[K][1] | null> {
		const queued = method === 'rewriteBytes' || method === 'rewriteCSS';
		let member = queued ? this.#pickIdle() : this.#pick();
		if (!member) {
			if (!queued || !this.#hasAlive()) return null;
			// Small external scripts/styles (<= 64 KB) take < 1 ms in WASM; fall back
			// to the SW thread immediately instead of waiting ~150-200 ms behind
			// large bundles.
			if (size > 0 && size <= INLINE_FALLBACK_MAX_BYTES && wait === undefined)
				return null;
			await new Promise<void>((wake) => {
				this.#queue.push({ size, wake });
			});
			member = this.#pickIdle();
			if (!member) return null;
		}
		member.busy++;
		member.load += size;
		// Scale timeout with payload size for multi-MB bundles (e.g. TeaVM/Emscripten
		// builds) so the worker finishes off-thread instead of being killed at 10s
		// and falling back to blocking the service worker main thread.
		const limit =
			wait ??
			Math.min(120_000, this.#timeout + Math.floor(size / (256 * 1024)) * 1000);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const callPromise = member.rpc.call(method, request, transfer);
			callPromise.catch(ignore);
			return await Promise.race([
				callPromise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						if (wait === undefined) this.#drop(member, `took over ${limit} ms`);
						reject(new Error('rewrite worker timed out'));
					}, limit);
				}),
			]);
		} catch (error) {
			return null;
		} finally {
			clearTimeout(timer);
			member.busy--;
			member.load -= size;
			if (member.alive && member.ready && member.busy === 0) this.#wakeNext();
		}
	}
	async #rewriteOne(
		script: string,
		url: StompURL,
		config: Config,
		type: ScriptType,
		source?: ScriptSource,
		preamble?: string,
		told?: RewrittenBy,
	): Promise<string | null> {
		if (!this.#hasAlive()) return null;
		const request: RewriteRequest = {
			script,
			url: url.toString(),
			directory: url.directory,
			codecKey: url.codec.key,
			config,
			type,
			scopes: routeScopeList(),
		};
		if (url.mark !== undefined) request.mark = url.mark;
		if (source !== undefined) request.source = source;
		if (preamble) request.preamble = preamble;
		const answer = await this.#call('rewrite', request, script.length);
		// the worker says the wasm module rewrote it (the only backend)
		if (answer === null || typeof answer === 'string') return answer;
		if (told) {
			told.by = answer.by;
			if (answer.map) told.map = answer.map;
		}
		return answer.output;
	}
	/**
	 * The script whose UTF-8 bytes `body` holds, rewritten by a worker from
	 * its bytes (src/wasm/rewriteBytes.ts): a Blob of its output's bytes,
	 * or the output as text where the worker made it of the decoded text;
	 * null when the caller must rewrite it itself. The bytes are handed
	 * over (BodyBytes.handOver): the caller has them again of `body` when
	 * no worker answers.
	 */
	rewriteBytes(
		body: BodyBytes,
		url: StompURL,
		config: Config,
		type: ScriptType,
		/** code to run first, after the worker's bootstrap (modifyJS's) */
		preamble?: string,
		omitHolder = false,
	): Promise<Blob | string | RewriteBytesLazy | null> {
		// Bail before handOver() detaches the buffer when no worker is ready or
		// a tiny <= 64 KB script will run inline on the SW thread immediately.
		if (
			!this.#hasAlive() ||
			(!this.#pickIdle() &&
				body.size > 0 &&
				body.size <= INLINE_FALLBACK_MAX_BYTES)
		)
			return RESOLVED_NULL;
		const bytes = body.handOver();
		const request: RewriteBytesRequest = {
			bytes,
			url: url.toString(),
			directory: url.directory,
			codecKey: url.codec.key,
			config,
			type,
			scopes: routeScopeList(),
		};
		if (url.mark !== undefined) request.mark = url.mark;
		if (preamble) request.preamble = preamble;
		if (omitHolder) request.omitHolder = true;
		return this.#call('rewriteBytes', request, body.size, undefined, [bytes]);
	}
	/**
	 * The content blocker's engine compiled by the worker with the least in
	 * hand (src/blocker/build.ts), which counts the lists' text as its load
	 * so scripts go to the others meanwhile. Null when none is ready, the
	 * module refused the lists or no answer came in ENGINE_BUILD_WAIT_MS:
	 * the caller compiles it itself. The worker is kept either way.
	 */
	async buildEngine(
		build: EngineBuild,
	): Promise<Uint8Array<ArrayBuffer> | null> {
		if (!this.#hasAlive()) return null;
		let size = 0;
		for (let i = 0; i < build.lists.length; i++)
			size += build.lists[i].text.length;
		const engine = await this.#call(
			'buildEngine',
			build,
			size,
			ENGINE_BUILD_WAIT_MS,
		);
		return engine ? new Uint8Array(engine) : null;
	}
	/**
	 * A document's inline script, rewritten by the worker with the least in
	 * hand (with its preamble). Null when none is ready or answered in time.
	 * `told` has the map of the output the rewrite handed over apart
	 * (src/prewrite.ts).
	 */
	async rewriteInline(
		script: string,
		url: StompURL,
		config: Config,
		type: ScriptType,
		preamble: string,
		told?: RewrittenBy,
	): Promise<string | null> {
		return this.#rewriteOne(
			script,
			url,
			config,
			type,
			APART_SOURCE,
			preamble,
			told,
		);
	}
	/**
	 * A document's inline script, rewritten with its preamble (a classic
	 * one's) and packed for the table (packRewrite under the access helper
	 * `access`) by the worker with the least in hand: the worker makes the
	 * preamble and cuts it and the holder out, so this thread never copies,
	 * hashes or compares the script's text and its rewrite (CNN's 2.46 MB
	 * inline script and its 7.9 MB rewrite held it 60 ms). Null when none is
	 * ready or answered in time, or the rewrite is the script as written.
	 */
	async packInline(
		script: string,
		url: StompURL,
		config: Config,
		type: ScriptType,
		access: string,
		told?: RewrittenBy,
	): Promise<PackedRewrite | null> {
		if (!this.#hasAlive()) return null;
		const request: RewriteRequest = {
			script,
			url: url.toString(),
			directory: url.directory,
			codecKey: url.codec.key,
			config,
			type,
			scopes: routeScopeList(),
			source: APART_SOURCE,
			pack: access,
		};
		if (url.mark !== undefined) request.mark = url.mark;
		const answer = await this.#call('rewrite', request, script.length);
		// (unpacked: the rewrite is the script as written, or a worker of an
		// older bundle made it without the preamble it was not sent; the page
		// rewrites it then)
		if (answer === null || typeof answer === 'string' || !answer.packed)
			return null;
		if (told) {
			told.by = answer.by;
			if (answer.map) told.map = answer.map;
		}
		return [answer.output, ...answer.packed];
	}
	/**
	 * A handler of a document's markup (an onclick's text), rewritten by the
	 * worker with the least in hand as the client rewrites it (`preamble`,
	 * src/prewrite.ts handlerPreamble): the text is kept by the client, so
	 * the output holds no holder statement. Null when none is ready or
	 * answered in time; `told` has the map handed over apart.
	 */
	async rewriteHandler(
		script: string,
		url: StompURL,
		config: Config,
		preamble: string,
		told?: RewrittenBy,
	): Promise<string | null> {
		return this.#rewriteOne(
			script,
			url,
			config,
			'generic',
			HANDLER_SOURCE,
			preamble,
			told,
		);
	}
	async rewriteCSS(
		css: string,
		url: StompURL,
		config: Config,
	): Promise<{ output: string; by?: 'wasm' } | null> {
		if (
			!this.#hasAlive() ||
			(!this.#pickIdle() &&
				css.length > 0 &&
				css.length <= INLINE_FALLBACK_MAX_BYTES)
		)
			return null;
		const request: RewriteCSSRequest = {
			css,
			url: url.toString(),
			directory: url.directory,
			codecKey: url.codec.key,
			config,
			scopes: routeScopeList(),
		};
		if (url.mark !== undefined) request.mark = url.mark;
		return this.#call('rewriteCSS', request, css.length);
	}
	/**
	 * The script rewritten by a worker, or null when the caller must rewrite
	 * it itself (none is ready or answered in time). `told` is which backend
	 * rewrote it: always the wasm module. The wasm rewriter takes even a 12 MB
	 * bundle whole faster than the old split's plan alone, so nothing is split.
	 */
	async rewrite(
		script: string,
		url: StompURL,
		config: Config,
		type: ScriptType,
		told?: RewrittenBy,
		/** code to run first, after the worker's bootstrap (modifyJS's) */
		preamble?: string,
	): Promise<string | null> {
		return this.#rewriteOne(
			script,
			url,
			config,
			type,
			SCRIPT_FILE,
			preamble,
			told,
		);
	}
}
