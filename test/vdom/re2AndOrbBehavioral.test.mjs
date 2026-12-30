import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const re2Mod = await loadTsModule('src/extensions/dnr/re2.ts');
const orbMod = await loadTsModule('src/server/orb.ts');

test('RE2 compileRE2, replaceFirst, and checkRewriteString handle valid and malformed patterns', () => {
	const ok = re2Mod.compileRE2('^https://([a-z]+)\\.example\\.com/(\\d+)$', {
		caseSensitive: true,
		maxMem: 2048,
		requireCapturing: true,
	});
	assert.equal(ok.ok, true);
	const re = new RegExp(ok.source, ok.flags);
	assert.equal(
		re2Mod.replaceFirst(
			'https://api.example.com/42',
			re,
			'https://\\1.invalid/id/\\2',
		),
		'https://api.invalid/id/42',
	);
	assert.equal(
		re2Mod.replaceFirst('https://other.example.org/42', re, 'x'),
		null,
	);

	// malformed pattern rejected cleanly without throwing
	const bad = re2Mod.compileRE2('([unclosed', {
		caseSensitive: true,
		maxMem: 2048,
		needGroups: false,
	});
	assert.equal(bad.ok, false);

	// checkRewriteString bounds
	assert.equal(re2Mod.checkRewriteString('https://\\1/\\2', 2), true);
	assert.equal(re2Mod.checkRewriteString('https://\\3/', 2), false);
});

test('ORB orbMedia identifies magic bytes and peekBody reads/cancels streams safely', async () => {
	// PNG magic bytes
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	assert.equal(orbMod.orbMedia(png), true);
	// plain text is not media
	assert.equal(orbMod.orbMedia(new TextEncoder().encode('hello world')), false);

	// peekBody preserves full stream bytes across multiple chunks
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2, 3]));
			controller.enqueue(new Uint8Array([4, 5, 6]));
			controller.close();
		},
	});
	const peeked = await orbMod.peekBody(stream, 4);
	assert.deepEqual([...peeked.head], [1, 2, 3, 4]);
	const all = new Uint8Array(await new Response(peeked.body).arrayBuffer());
	assert.deepEqual([...all], [1, 2, 3, 4, 5, 6]);

	// cancelling the returned peeked body mid-stream does not throw
	const slow = new ReadableStream({
		pull(controller) {
			controller.enqueue(new Uint8Array([7, 8, 9]));
		},
	});
	const p2 = await orbMod.peekBody(slow, 2);
	await p2.body.cancel();
});
