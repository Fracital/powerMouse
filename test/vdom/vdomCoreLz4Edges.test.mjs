import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const vdomMod = new WebAssembly.Module(
	fs.readFileSync('src/wasm/vdomCore.wasm'),
);
const vdom = new WebAssembly.Instance(vdomMod, {}).exports;

function roundtripLz4(src) {
	const p = vdom.alloc(src.length);
	if (src.length > 0) {
		new Uint8Array(vdom.memory.buffer, p, src.length).set(src);
	}
	const rc = vdom.lz4_compress(p, src.length);
	assert.equal(rc, 0, 'lz4_compress failed');
	const comp = new Uint8Array(
		vdom.memory.buffer,
		vdom.out_ptr(),
		vdom.out_len(),
	).slice();
	vdom.dealloc(p, src.length);
	vdom.clear_out();

	const cp = vdom.alloc(comp.length);
	if (comp.length > 0) {
		new Uint8Array(vdom.memory.buffer, cp, comp.length).set(comp);
	}
	const drc = vdom.lz4_decompress(cp, comp.length, src.length);
	assert.equal(drc, 0, 'lz4_decompress failed');
	const dec = new Uint8Array(
		vdom.memory.buffer,
		vdom.out_ptr(),
		vdom.out_len(),
	).slice();
	vdom.dealloc(cp, comp.length);
	vdom.clear_out();

	assert.equal(dec.length, src.length);
	assert.deepEqual(dec, src);
	return comp;
}

describe('vdomCore.wasm LZ4 edge sizes', () => {
	test('roundtrips 0B, 1B, 15B, 16B, 64KB, and 256KB payloads exactly', () => {
		let seed = 0x9e3779b9;
		const next = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const make = (n, fn) => {
			const buf = new Uint8Array(n);
			for (let i = 0; i < n; i++) buf[i] = fn(i);
			return buf;
		};

		roundtripLz4(new Uint8Array(0));
		roundtripLz4(new Uint8Array([42]));
		roundtripLz4(make(15, (i) => i));
		roundtripLz4(make(16, (i) => i));

		const z64 = roundtripLz4(new Uint8Array(65536));
		assert.ok(z64.length < 1024);

		const z256 = roundtripLz4(new Uint8Array(262144));
		assert.ok(z256.length < 4096);

		roundtripLz4(make(65536, () => next() & 0xff));

		const html = new TextEncoder().encode(
			'<div class="card"><span>hello world</span></div>\n'.repeat(5350),
		);
		const compHtml = roundtripLz4(html);
		assert.ok(compHtml.length < html.length / 20);
	});
});
