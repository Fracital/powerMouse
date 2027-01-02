// An instance of the blocker's wasm module (rust/block, assets/blocker.wasm)
// in the service worker: the buffer ABI of src/wasm/module.ts, with bytes in
// and out as well as strings (a serialized engine is not text), and the one
// import answered here: the public suffix list, from what the worker already
// asks for its cookie jar and its partitions (src/suffix.ts: the suffix
// module when the worker holds it, tldts otherwise), so the crate's own copy
// stays out of the artifact.
import { getDomain } from '../suffix';
import type { BufferExports } from '../wasm/module';

/** the operations `r` takes in the low byte of its flags (rust/block/src/lib.rs) */
export const OP = {
	addList: 1,
	build: 2,
	load: 3,
	resources: 4,
	check: 5,
	csp: 6,
	cosmetic: 7,
	classIds: 8,
	drop: 9,
} as const;
/** bit 8 of the flags of an `addList`: the list may use `trusted-*` scriptlets */
export const FLAG_TRUSTED = 1 << 8;
/** bit 9: a hosts file */
export const FLAG_HOSTS = 1 << 9;

/** the statuses `r` answers besides 0 */
export const STATUS_NO_ENGINE = 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

/** the registrable domain (eTLD+1) of a hostname, as the lists' `$domain=` and third-party rules need it */
export function registrableDomain(host: string): string | null {
	return getDomain(host, true);
}

const DOMAIN_CACHE_LIMIT = 512;

export class BlockerInstance {
	readonly #exports: BufferExports;
	#memBuf: ArrayBuffer | null = null;
	#memU8: Uint8Array<ArrayBuffer> | null = null;
	#domainCache = new Map<string, Uint8Array | null>();
	constructor(module: WebAssembly.Module) {
		const instance = new WebAssembly.Instance(module, {
			e: {
				r: (kind: number, ptr: number, len: number): number => {
					if (kind !== 1) return -1;
					const host = decoder.decode(this.#mem().subarray(ptr, ptr + len));
					let bytes = this.#domainCache.get(host);
					if (bytes === undefined) {
						const domain = registrableDomain(host);
						bytes = domain === null ? null : encoder.encode(domain);
						if (this.#domainCache.size >= DOMAIN_CACHE_LIMIT) {
							let drop = DOMAIN_CACHE_LIMIT >>> 2;
							for (const k of this.#domainCache.keys()) {
								this.#domainCache.delete(k);
								if (--drop <= 0) break;
							}
						}
						this.#domainCache.set(host, bytes);
					}
					if (bytes === null || bytes.length > len) return -1;
					const dst = this.#exports.b();
					this.#mem().set(bytes, dst);
					return bytes.length;
				},
			},
		});
		this.#exports = instance.exports as unknown as BufferExports;
	}
	#mem(): Uint8Array<ArrayBuffer> {
		const buf = this.#exports.memory.buffer;
		if (buf !== this.#memBuf || this.#memU8 === null) {
			this.#memBuf = buf;
			this.#memU8 = new Uint8Array(buf);
		}
		return this.#memU8;
	}
	/** the operation `flags` names on `input`; its status and, when 0, its output */
	call(input: Uint8Array | string, flags: number): number {
		if (typeof input === 'string') {
			const len = input.length;
			if (len === 0) {
				const ptr = this.#exports.a(0);
				return this.#exports.r(ptr, 0, flags);
			}
			const ptr = this.#exports.a(len);
			const mem = this.#mem();
			let ascii = true;
			for (let i = 0; i < len; i++) {
				const c = input.charCodeAt(i);
				if (c > 127) {
					ascii = false;
					break;
				}
				mem[ptr + i] = c;
			}
			if (ascii) return this.#exports.r(ptr, len, flags);
			const bytes = encoder.encode(input);
			const utf8Ptr = this.#exports.a(bytes.length);
			this.#mem().set(bytes, utf8Ptr);
			return this.#exports.r(utf8Ptr, bytes.length, flags);
		}
		const ptr = this.#exports.a(input.length);
		if (input.length) this.#mem().set(input, ptr);
		return this.#exports.r(ptr, input.length, flags);
	}
	/** the last call's output, as text */
	text(): string {
		const len = this.#exports.n();
		if (!len) return '';
		const ptr = this.#exports.p();
		return decoder.decode(this.#mem().subarray(ptr, ptr + len));
	}
	/** the last call's output, copied out */
	bytes(): Uint8Array<ArrayBuffer> {
		const len = this.#exports.n();
		if (!len) return EMPTY_BYTES;
		const ptr = this.#exports.p();
		return this.#mem().slice(ptr, ptr + len);
	}
	/** how much linear memory the instance holds now */
	get memoryBytes(): number {
		return this.#exports.memory.buffer.byteLength;
	}
}
