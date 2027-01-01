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

test('VirtualTextDecoder handles split emoji, split BOM, truncated flush, and fatal state reset', async () => {
	const { VirtualTextDecoder } = await loadWebPlatform();

	// Split multi-byte emoji across 3 streaming chunks
	const emojiDec = new VirtualTextDecoder('utf-8');
	const emojiBytes = new TextEncoder().encode('a\u{1f600}b');
	assert.equal(emojiDec.decode(emojiBytes.slice(0, 2), { stream: true }), 'a');
	assert.equal(emojiDec.decode(emojiBytes.slice(2, 4), { stream: true }), '');
	assert.equal(emojiDec.decode(emojiBytes.slice(4)), '\u{1f600}b');

	// Split UTF-8 BOM [0xef, 0xbb] + [0xbf, 0x61] is stripped
	const bomDec = new VirtualTextDecoder('utf-8');
	assert.equal(
		bomDec.decode(new Uint8Array([0xef, 0xbb]), { stream: true }),
		'',
	);
	assert.equal(bomDec.decode(new Uint8Array([0xbf, 0x61])), 'a');

	// Truncated lead byte flushes to U+FFFD on final decode
	const truncDec = new VirtualTextDecoder('utf-8');
	assert.equal(truncDec.decode(new Uint8Array([0xc3]), { stream: true }), '');
	assert.equal(truncDec.decode(), '\ufffd');

	// fatal: true throws on truncated stream flush and resets state cleanly
	const fatalDec = new VirtualTextDecoder('utf-8', { fatal: true });
	assert.equal(fatalDec.decode(new Uint8Array([0xc3]), { stream: true }), '');
	assert.throws(() => fatalDec.decode(), TypeError);
	assert.equal(fatalDec.decode(new Uint8Array([0x61])), 'a');
});
