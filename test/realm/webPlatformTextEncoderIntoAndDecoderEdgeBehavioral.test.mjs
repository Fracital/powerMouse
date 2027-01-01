import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualTextEncoder.encodeInto handles empty input, partial buffers, and surrogate boundaries', async () => {
	const { VirtualTextEncoder } = await loadWebPlatform();
	const enc = new VirtualTextEncoder();

	// Empty input
	const emptyDst = new Uint8Array(4);
	assert.deepEqual(enc.encodeInto('', emptyDst), { read: 0, written: 0 });

	// Partial buffer stops cleanly before incomplete ASCII
	const smallDst = new Uint8Array(3);
	const r1 = enc.encodeInto('abcdef', smallDst);
	assert.deepEqual(r1, { read: 3, written: 3 });
	assert.equal(new TextDecoder().decode(smallDst), 'abc');

	// Surrogate pair requires 4 bytes; buffer with 3 bytes remaining stops before pair
	const emojiDst = new Uint8Array(4);
	const r2 = enc.encodeInto('a\u{1f600}', emojiDst);
	assert.deepEqual(r2, { read: 1, written: 1 });
	assert.equal(emojiDst[0], 0x61);

	// Exact fit for ASCII + 4-byte emoji
	const fullDst = new Uint8Array(5);
	const r3 = enc.encodeInto('a\u{1f600}', fullDst);
	assert.deepEqual(r3, { read: 3, written: 5 });
	assert.equal(new TextDecoder().decode(fullDst), 'a\u{1f600}');
});

test('VirtualTextDecoder handles fatal UTF-8, ignoreBOM, and streaming split emoji', async () => {
	const { VirtualTextDecoder } = await loadWebPlatform();

	// fatal: true rejects invalid byte sequences
	const fatalDec = new VirtualTextDecoder('utf-8', { fatal: true });
	assert.throws(() => fatalDec.decode(new Uint8Array([0xff])), TypeError);
	assert.throws(() => fatalDec.decode(new Uint8Array([0xc3, 0x28])), TypeError);

	// ignoreBOM toggles stripping of leading UTF-8 BOM
	const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
	assert.equal(new VirtualTextDecoder('utf-8').decode(withBom), 'hi');
	assert.equal(
		new VirtualTextDecoder('utf-8', { ignoreBOM: true }).decode(withBom),
		'\ufeffhi',
	);

	// stream: true buffers split multi-byte UTF-8 sequence across decode calls
	const streamDec = new VirtualTextDecoder('utf-8');
	const emojiBytes = new TextEncoder().encode('x\u{1f600}y');
	assert.equal(streamDec.decode(emojiBytes.slice(0, 3), { stream: true }), 'x');
	assert.equal(streamDec.decode(emojiBytes.slice(3, 4), { stream: true }), '');
	assert.equal(streamDec.decode(emojiBytes.slice(4)), '\u{1f600}y');
});
