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

test('VirtualTextEncoder and VirtualTextDecoder match host UTF-8 fast path and preserve fallback modes', async () => {
	const { VirtualTextEncoder, VirtualTextDecoder, VirtualBlob } =
		await loadWebPlatform();

	const enc = new VirtualTextEncoder();
	const dec = new VirtualTextDecoder();
	const hostEnc = new TextEncoder();
	const hostDec = new TextDecoder('utf-8');

	const sample = 'hello \u00e9 \u2603 \u{1f600} '.repeat(220);
	const encoded = enc.encode(sample);
	assert.deepEqual(encoded, hostEnc.encode(sample));
	assert.equal(dec.decode(encoded), hostDec.decode(encoded));

	// BOM stripped by default, preserved with ignoreBOM: true
	const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62]);
	assert.equal(dec.decode(withBom), 'ab');
	assert.equal(
		new VirtualTextDecoder('utf-8', { ignoreBOM: true }).decode(withBom),
		'\ufeffab',
	);

	// fatal: true throws TypeError on invalid UTF-8
	assert.throws(() => {
		new VirtualTextDecoder('utf-8', { fatal: true }).decode(
			new Uint8Array([0xff]),
		);
	}, TypeError);

	// streaming decode keeps partial multi-byte sequence across calls
	const streamDec = new VirtualTextDecoder('utf-8');
	const emoji = hostEnc.encode('\u{1f600}');
	assert.equal(streamDec.decode(emoji.slice(0, 2), { stream: true }), '');
	assert.equal(streamDec.decode(emoji.slice(2)), '\u{1f600}');

	// VirtualBlob string sizing stays exact
	const blob = new VirtualBlob([sample]);
	assert.equal(blob.size, encoded.byteLength);
	assert.equal(await blob.text(), sample);
});
