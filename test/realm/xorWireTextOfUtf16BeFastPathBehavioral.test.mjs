import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadXorWire() {
	const built = await esbuild.build({
		entryPoints: ['src/xorWire.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('xorWire textOf preserves exact UTF-16BE semantics including BOM, lone surrogates, ASCII rejection, and SharedArrayBuffer', async () => {
	const { bytesOf, textOf } = await loadXorWire();

	// Empty and ASCII
	assert.equal(textOf(new Uint8Array(0)), '');
	assert.equal(textOf(bytesOf('hello-world')), 'hello-world');

	// Non-canonical wide ASCII must return null
	const wideAscii = new Uint8Array([0xff, 0x00, 0x61, 0x00, 0x62]);
	assert.equal(textOf(wideAscii), null);
	// Even length wide payload must return null
	assert.equal(textOf(new Uint8Array([0xff, 0x00, 0xe9, 0x00])), null);

	// Non-ASCII short, medium, long, BOM-prefixed, and chunk-boundary lengths
	const samples = [
		'caf\u00e9',
		'\uFEFF' + 'caf\u00e9'.repeat(30),
		'\u2603\u00e9'.repeat(64),
		'x'.repeat(200) + '\u00e9' + 'y'.repeat(300),
		'\u4e2d\u6587'.repeat(5000),
		// Surrogate pair (valid emoji)
		'emoji-\u{1F600}-'.repeat(20),
		// Lone high and low surrogates must survive verbatim
		'lone-hi-\uD800-' + '\u00e9'.repeat(40),
		'lone-lo-\uDC00-' + '\u00e9'.repeat(40),
	];
	for (const s of samples) {
		const b = bytesOf(s);
		assert.equal(textOf(b), s, `round-trip mismatch for len=${s.length}`);
	}

	// SharedArrayBuffer-backed view must not throw
	if (typeof SharedArrayBuffer === 'function') {
		const s = '\uFEFF' + '\u00e9a'.repeat(40);
		const b = bytesOf(s);
		const sab = new SharedArrayBuffer(b.length);
		const view = new Uint8Array(sab);
		view.set(b);
		assert.equal(textOf(view), s);
	}
});
