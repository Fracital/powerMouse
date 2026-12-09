// Minimal sync + off-main-thread pooled WASM JS rewriter for DirectLoader.
// Calls core.wasm's `rewriter` exports directly without pulling in SourceMap
// VLQ builders, HTML scanners, or PSL tables (saves ~10.5 KB in direct.mjs).

const FLAG_MODULE = 2;
const DEFAULT_MEM_LIMIT = 64 * 1024 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

interface DirectWasmExports {
	memory: WebAssembly.Memory;
	a(len: number): number;
	jc?(ptr: number, len: number): number;
	jr(ptr: number, len: number, flags: number): number;
	jp(): number;
	jn(): number;
}

function buildDirectCfg(apiName: string): string {
	return (
		`api\t${apiName}\n` +
		'pass.imports\t1\n' +
		'pass.globals\t1\n' +
		'pass.eval\t1\n' +
		'pass.postMessage\t1\n' +
		'pass.memberAccess\t1\n' +
		'pass.functionMarks\t0\n' +
		'pass.stripDebugger\t1'
	);
}

export interface SyncRewriter {
	rewrite(code: string, isModule?: boolean): string;
	dispose(): void;
}

export interface AsyncRewriter {
	rewriteBytes(bytes: Uint8Array, isModule: boolean): Promise<string>;
	dispose(): void;
}

/**
 * Ultra-thin synchronous `core.wasm` JS rewriter used for `eval`, `Function`,
 * inline `<script>`, and fallback when Web Workers are unavailable.
 */
export function createDirectSyncRewriter(
	module: WebAssembly.Module,
	apiName: string,
): SyncRewriter {
	const cfgBytes = enc.encode(buildDirectCfg(apiName));
	let inst: DirectWasmExports | null = null;

	const acquire = (): DirectWasmExports => {
		if (!inst) {
			const raw = new WebAssembly.Instance(module, {
				e: { j: () => 0, s: () => 0 },
			}).exports as unknown as DirectWasmExports;
			if (raw.jc) {
				const p = raw.a(cfgBytes.byteLength);
				new Uint8Array(raw.memory.buffer, p, cfgBytes.byteLength).set(cfgBytes);
				raw.jc(p, cfgBytes.byteLength);
			}
			inst = raw;
		}
		return inst;
	};

	return {
		rewrite(code: string, isModule = false): string {
			if (!code || !code.trim()) return code;
			const wasm = acquire();
			const input = enc.encode(code);
			const p = wasm.a(input.byteLength);
			new Uint8Array(wasm.memory.buffer, p, input.byteLength).set(input);
			const status = wasm.jr(p, input.byteLength, isModule ? FLAG_MODULE : 0);
			let out = code;
			if (status === 0) {
				out = dec.decode(
					new Uint8Array(wasm.memory.buffer, wasm.jp(), wasm.jn()),
				);
			}
			if (wasm.memory.buffer.byteLength > DEFAULT_MEM_LIMIT) inst = null;
			return out;
		},
		dispose() {
			inst = null;
		},
	};
}

// Minified self-contained worker source for zero-copy off-main-thread rewrites.
const WORKER_SOURCE =
	'let m,c="",i;const e=new TextEncoder,d=new TextDecoder;' +
	'const mk=()=>{const x=new WebAssembly.Instance(m,{e:{j:()=>0,s:()=>0}}).exports;' +
	'if(c&&x.jc){const b=e.encode(c),p=x.a(b.byteLength);new Uint8Array(x.memory.buffer,p,b.byteLength).set(b);x.jc(p,b.byteLength);}return x;};' +
	`self.onmessage=v=>{const g=v.data;if(g.i){m=g.m;c=g.c||"";i=mk();self.postMessage({r:1});return;}` +
	`try{if(!i)i=mk();const u=new Uint8Array(g.b),p=i.a(u.byteLength);new Uint8Array(i.memory.buffer,p,u.byteLength).set(u);` +
	`const s=i.jr(p,u.byteLength,g.f?${FLAG_MODULE}:0);` +
	`const o=s===0?d.decode(new Uint8Array(i.memory.buffer,i.jp(),i.jn())):d.decode(u);` +
	`if(i.memory.buffer.byteLength>${DEFAULT_MEM_LIMIT})i=null;self.postMessage({k:g.k,o});}` +
	'catch(err){self.postMessage({k:g.k,e:String(err)});}};';

interface WorkerSlot {
	worker: Worker;
	pending: Map<
		number,
		{ resolve: (code: string) => void; reject: (err: unknown) => void }
	>;
	broken: boolean;
}

/**
 * Spawns a lazy multi-core pool of Blob Web Workers backed by an already-compiled
 * `WebAssembly.Module` (up to 4 workers, dispatched to least-loaded worker).
 * Returns `null` if `Worker` or `Blob` is unavailable or blocked by CSP.
 */
export function createDirectRewriteWorker(
	module: WebAssembly.Module,
	apiName: string,
): AsyncRewriter | null {
	if (
		typeof Worker !== 'function' ||
		typeof Blob !== 'function' ||
		typeof URL === 'undefined' ||
		typeof URL.createObjectURL !== 'function'
	) {
		return null;
	}

	let blobUrl = '';
	try {
		blobUrl = URL.createObjectURL(
			new Blob([WORKER_SOURCE], { type: 'text/javascript' }),
		);
	} catch {
		return null;
	}

	const cfg = buildDirectCfg(apiName);
	const cores =
		typeof navigator !== 'undefined' && navigator.hardwareConcurrency
			? navigator.hardwareConcurrency
			: 2;
	const maxWorkers = Math.max(1, Math.min(cores, 4));
	const slots: WorkerSlot[] = [];
	let nextId = 1;
	let disposed = false;

	const spawnSlot = (): WorkerSlot | null => {
		try {
			const worker = new Worker(blobUrl);
			const slot: WorkerSlot = {
				worker,
				pending: new Map(),
				broken: false,
			};
			worker.onmessage = (ev: MessageEvent) => {
				const d = ev.data as { r?: number; k?: number; o?: string; e?: string };
				if (d.r) return;
				if (d.k === undefined) return;
				const p = slot.pending.get(d.k);
				if (!p) return;
				slot.pending.delete(d.k);
				if (d.e !== undefined) p.reject(new Error(d.e));
				else p.resolve(d.o ?? '');
			};
			worker.onerror = (ev) => {
				slot.broken = true;
				for (const [, p] of slot.pending)
					p.reject(ev.error ?? new Error(ev.message));
				slot.pending.clear();
			};
			worker.postMessage({ i: 1, m: module, c: cfg });
			slots.push(slot);
			return slot;
		} catch {
			return null;
		}
	};

	// Verify first worker can spawn (catches CSP worker-src blocks up front)
	if (!spawnSlot()) {
		try {
			URL.revokeObjectURL(blobUrl);
		} catch {
			// ignore
		}
		return null;
	}

	const pickSlot = (): WorkerSlot | null => {
		let best: WorkerSlot | null = null;
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i]!;
			if (s.broken) continue;
			if (!best || s.pending.size < best.pending.size) best = s;
		}
		// Lazily grow pool when existing workers are busy
		if (best && best.pending.size > 0 && slots.length < maxWorkers) {
			const extra = spawnSlot();
			if (extra) return extra;
		}
		return best;
	};

	return {
		rewriteBytes(bytes: Uint8Array, isModule: boolean): Promise<string> {
			if (disposed) return Promise.reject(new Error('disposed'));
			const slot = pickSlot();
			if (!slot) return Promise.reject(new Error('worker unavailable'));
			return new Promise((resolve, reject) => {
				const k = nextId++;
				slot.pending.set(k, { resolve, reject });
				const copy = bytes.slice();
				slot.worker.postMessage({ k, b: copy.buffer, f: isModule ? 1 : 0 }, [
					copy.buffer,
				]);
			});
		},
		dispose() {
			disposed = true;
			for (let i = 0; i < slots.length; i++) {
				const s = slots[i]!;
				s.broken = true;
				for (const [, p] of s.pending) p.reject(new Error('disposed'));
				s.pending.clear();
				s.worker.terminate();
			}
			slots.length = 0;
			try {
				URL.revokeObjectURL(blobUrl);
			} catch {
				// ignore
			}
		},
	};
}
