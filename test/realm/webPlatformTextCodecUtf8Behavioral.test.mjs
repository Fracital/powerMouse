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

test('VirtualTextEncoder and VirtualTextDecoder roundtrip ASCII, Latin-1, CJK, and emoji', async () => {
	const { VirtualTextEncoder, VirtualTextDecoder } = await loadWebPlatform();
	const enc = new VirtualTextEncoder();
	const dec = new VirtualTextDecoder('utf-8');

	assert.equal(enc.encoding, 'utf-8');
	assert.equal(dec.encoding, 'utf-8');

	for (const sample of [
		'',
		'plain ASCII 123',
		'café naïve',
		'日本語テスト',
		'🚀🎉🔥',
	]) {
		const bytes = enc.encode(sample);
		assert.deepEqual(bytes, new TextEncoder().encode(sample));
		assert.equal(dec.decode(bytes), sample);
	}

	const dest = new Uint8Array(6);
	const written = enc.encodeInto('a😀b', dest);
	assert.equal(written.read, 4);
	assert.equal(written.written, 6);
	assert.equal(dec.decode(dest), 'a😀b');
});

test('VirtualTextDecoder handles invalid UTF-8 with replacement and fatal modes', async () => {
	const { VirtualTextDecoder } = await loadWebPlatform();
	const lenient = new VirtualTextDecoder('utf-8', { fatal: false });
	const fatal = new VirtualTextDecoder('utf-8', { fatal: true });

	const bad = new Uint8Array([0x61, 0xff, 0xfe, 0x62]);
	assert.equal(lenient.decode(bad), 'a\ufffd\ufffdb');
	assert.throws(
		() => fatal.decode(bad),
		(err) => err.name === 'TypeError',
	);

	const truncated = new Uint8Array([0xc3]);
	assert.equal(lenient.decode(truncated), '\ufffd');
	assert.throws(
		() => fatal.decode(truncated),
		(err) => err.name === 'TypeError',
	);
});
