import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

test('serviceWorker pathnameOf fast path matches new URL(url).pathname across valid and edge-case URLs', async () => {
	const src = fs.readFileSync(
		path.resolve('src/server/serviceWorker.ts'),
		'utf8',
	);
	const hsStart = src.indexOf('function canonicalHostStart(');
	const hsEnd = src.indexOf('function canonicalHostEnd(', hsStart);
	const poStart = src.indexOf('function pathnameOf(');
	const poEnd = src.indexOf(
		'/** zero-alloc pathname+search extraction',
		poStart,
	);
	assert.notEqual(hsStart, -1, 'canonicalHostStart not found');
	assert.notEqual(hsEnd, -1, 'canonicalHostEnd not found');
	assert.notEqual(poStart, -1, 'pathnameOf not found');
	assert.notEqual(poEnd, -1, 'pathnameOf end not found');

	const snippet =
		src.slice(hsStart, hsEnd) +
		'\n' +
		src.slice(poStart, poEnd) +
		'\nexport { pathnameOf };';

	const res = await esbuild.build({
		stdin: { contents: snippet, loader: 'ts', sourcefile: 'pathnameOf.ts' },
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('module', 'exports', res.outputFiles[0].text)(mod, mod.exports);
	const { pathnameOf } = mod.exports;

	const urls = [
		'https://stomp.example/stomp/k7qx2m/document/abc',
		'http://stomp.example/stomp/id/script?v=1#hash',
		'https://stomp.example/stomp/a/b/c#frag',
		'https://stomp.example',
		'https://stomp.example?a=1',
		'https://stomp.example/a/../b/c',
		'https://stomp.example/a/./b',
		'https://stomp.example/a\\b',
		'https://stomp.example/a b',
		'https://stomp.example/café',
		'https://stomp.example/%2e%2e/x',
		'https://STOMP.EXAMPLE/stomp/id/x',
		'wss://stomp.example/ws/path?x=1',
		'file:///tmp/test.html',
	];

	for (const u of urls) {
		assert.equal(pathnameOf(u), new URL(u).pathname, u);
	}
	assert.throws(() => pathnameOf('not-a-url'), TypeError);
});
