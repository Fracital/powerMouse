import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const entry = path.resolve('src/realm/mdnWebPlatform.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualBlob coerces non-string parts, sizes UTF-8, and accepts ArrayBuffer/Int16Array', async () => {
	const { VirtualBlob } = await loadWebPlatform();

	// E314: non-string parts stringify identically to native Blob
	const coerced = new VirtualBlob([undefined, null, 123]);
	assert.equal(await coerced.text(), 'undefinednull123');

	// E315: CJK 2 chars = 6 UTF-8 bytes
	const cjk = new VirtualBlob(['\u4e2d\u6587']);
	assert.equal(cjk.size, 6);
	assert.equal(await cjk.text(), '\u4e2d\u6587');

	// E316: emoji 1 code point = 4 UTF-8 bytes
	const emoji = new VirtualBlob(['\u{1f600}']);
	assert.equal(emoji.size, 4);
	assert.equal(await emoji.text(), '\u{1f600}');

	// E317: raw ArrayBuffer(5)
	const abBlob = new VirtualBlob([new ArrayBuffer(5)]);
	assert.equal(abBlob.size, 5);
	assert.deepEqual(Array.from(await abBlob.bytes()), [0, 0, 0, 0, 0]);

	// E318: Int16Array preserves underlying byte order
	const i16 = new Int16Array([0x0201]);
	const i16Blob = new VirtualBlob([i16]);
	assert.equal(i16Blob.size, 2);
	assert.deepEqual(
		Array.from(await i16Blob.bytes()),
		Array.from(new Uint8Array(i16.buffer)),
	);
});
