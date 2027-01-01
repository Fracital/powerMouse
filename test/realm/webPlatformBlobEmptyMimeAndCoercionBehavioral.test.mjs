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

test('VirtualFile clears MIME types containing NUL and VirtualBlob handles empty, coerced, and CJK inputs', async () => {
	const { VirtualFile, VirtualBlob, VirtualTextEncoder, VirtualTextDecoder } =
		await loadWebPlatform();

	// MIME type with NUL byte clears to '' matching native File (E312)
	const badMime = new VirtualFile(['hi'], 'doc.txt', {
		type: 'text/\x00plain',
	});
	assert.equal(badMime.type, '');

	// Empty VirtualBlob (E313)
	const empty = new VirtualBlob([]);
	assert.equal(empty.size, 0);
	assert.equal(await empty.text(), '');
	assert.equal((await empty.arrayBuffer()).byteLength, 0);

	// Non-string part coercion matches native Blob (E314)
	const coerced = new VirtualBlob([undefined, null, 123]);
	assert.equal(await coerced.text(), 'undefinednull123');

	// CJK UTF-8 byte sizing matches native Blob (E315)
	const cjk = new VirtualBlob(['\u4e2d\u6587']);
	assert.equal(cjk.size, 6);
	assert.equal(await cjk.text(), '\u4e2d\u6587');

	// TextEncoder/TextDecoder roundtrip with CJK and empty input
	const enc = new VirtualTextEncoder();
	const dec = new VirtualTextDecoder('utf-8');
	assert.equal(enc.encode('').byteLength, 0);
	assert.equal(dec.decode(enc.encode('\u4e2d\u6587')), '\u4e2d\u6587');
});
