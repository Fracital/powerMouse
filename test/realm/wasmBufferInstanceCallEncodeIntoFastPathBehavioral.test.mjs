import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModuleTs() {
	const built = await esbuild.build({
		entryPoints: ['src/wasm/module.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('BufferInstance.call encodes via encodeInto on kept-buffer modules and matches fallback path', async () => {
	const src = readFileSync('src/wasm/module.ts', 'utf8');
	assert.ok(src.includes('const { i: buffer, x: run } = this.#exports;'));
	assert.ok(
		src.includes('encoder.encodeInto(input, this.#view(buffer(room), room))'),
	);

	const { BufferInstance } = await loadModuleTs();
	const enc = new TextEncoder();
	const dec = new TextDecoder();

	function makeFakeExports(withKept) {
		const memory = new WebAssembly.Memory({ initial: 2 });
		let heap = 64;
		let outPtr = 0;
		let outLen = 0;
		let keptPtr = 0;
		let keptCap = 0;
		const run = (ptr, len, flags) => {
			const bytes = new Uint8Array(memory.buffer, ptr, len);
			const text = dec.decode(bytes);
			if (text === '__decline__') return 7;
			const resp = enc.encode(`${flags}:${text}`);
			outPtr = heap;
			outLen = resp.length;
			heap += resp.length + 16;
			new Uint8Array(memory.buffer, outPtr, outLen).set(resp);
			return 0;
		};
		const exports = {
			memory,
			a: (len) => {
				const ptr = heap;
				heap += len + 16;
				return ptr;
			},
			r: run,
			p: () => outPtr,
			n: () => outLen,
		};
		if (withKept) {
			exports.i = (need) => {
				if (need > keptCap) {
					const nextPtr = heap;
					heap += need + 64;
					if (keptCap > 0) {
						new Uint8Array(memory.buffer, nextPtr, keptCap).set(
							new Uint8Array(memory.buffer, keptPtr, keptCap),
						);
					}
					keptPtr = nextPtr;
					keptCap = need;
				}
				return keptPtr;
			};
			exports.x = (len, flags) => run(keptPtr, len, flags);
		}
		return exports;
	}

	const kept = new BufferInstance(makeFakeExports(true), () => null);
	const fallback = new BufferInstance(makeFakeExports(false), () => null);

	const inputs = [
		'',
		'console.log("hi");',
		'caf\u00e9 \u2603 \u{1F680}',
		'a'.repeat(50) + '\u4e2d\u6587'.repeat(30) + 'b'.repeat(20),
		'lone-\uD800-surrogate-\uDC00-end',
		'__decline__',
	];
	for (const input of inputs) {
		assert.deepEqual(kept.call(input, 3), fallback.call(input, 3));
	}
});
