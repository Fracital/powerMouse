import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const inlineEntry = path.resolve('src/server/inline.ts');
	const cacheMarksEntry = path.resolve('src/server/cacheMarks.ts');
	const keptLoadsEntry = path.resolve('src/server/keptLoads.ts');
	const res = await esbuild.build({
		stdin: {
			contents: [
				`export { INLINE_TOKEN, putInline, takeInline } from ${JSON.stringify(inlineEntry)};`,
				`export { newCacheSecret, useCacheSecret, cacheMarkOf, keepCacheSecretWith, renewCacheSecret } from ${JSON.stringify(cacheMarksEntry)};`,
				`export { noteKeptLoad, keptLoads } from ${JSON.stringify(keptLoadsEntry)};`,
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/server/inline.ts, cacheMarks.ts, and keptLoads.ts', () => {
	it('validates INLINE_TOKEN and handles putInline/takeInline order and directory scoping', async () => {
		const { INLINE_TOKEN, putInline, takeInline } = await loadModules();
		const tok1 = 'AbCdEf0123456789_-abcd';
		const tok2 = 'ZxYwVu9876543210_-wxyz';
		const tok3 = 'MnOpQr1122334455_-stuv';

		assert.equal(INLINE_TOKEN.test(tok1), true);
		assert.equal(INLINE_TOKEN.test('short'), false);
		assert.equal(INLINE_TOKEN.test('AbCdEf0123456789+/abcd'), false);

		// put before take: single-use.
		putInline(tok1, {
			directory: '/stomp/dir1/',
			markup: '<p>one</p>',
			url: 'https://example.test/one',
		});
		const got1 = await takeInline(tok1, '/stomp/dir1/');
		assert.equal(got1?.markup, '<p>one</p>');

		// Foreign directory returns null and consumes the token.
		putInline(tok2, {
			directory: '/stomp/dir1/',
			markup: '<p>two</p>',
			url: 'https://example.test/two',
		});
		assert.equal(await takeInline(tok2, '/stomp/other/'), null);

		// take before put (race): resolves when put arrives.
		const pending = takeInline(tok3, '/stomp/dir1/');
		putInline(tok3, {
			directory: '/stomp/dir1/',
			markup: '<p>three</p>',
			url: 'https://example.test/three',
		});
		const got3 = await pending;
		assert.equal(got3?.markup, '<p>three</p>');
	});

	it('derives distinct 16-char cache marks per site/controller and rotates on renewCacheSecret', async () => {
		const {
			newCacheSecret,
			useCacheSecret,
			cacheMarkOf,
			keepCacheSecretWith,
			renewCacheSecret,
		} = await loadModules();

		assert.equal(cacheMarkOf('https://a.example'), '');

		const secret = newCacheSecret();
		assert.match(secret, /^[0-9a-f]{64}$/);
		useCacheSecret('not-valid');
		assert.equal(cacheMarkOf('https://a.example'), '');

		useCacheSecret(secret);
		assert.equal(cacheMarkOf(null), '');
		const mA = cacheMarkOf('https://a.example');
		const mB = cacheMarkOf('https://b.example');
		const mAC = cacheMarkOf('https://a.example', 'sw-1');
		assert.equal(mA.length, 16);
		assert.equal(cacheMarkOf('https://a.example'), mA);
		assert.notEqual(mA, mB);
		assert.notEqual(mA, mAC);

		let saved = '';
		keepCacheSecretWith(async (next) => {
			saved = next;
		});
		await renewCacheSecret();
		assert.match(saved, /^[0-9a-f]{64}$/);
		assert.notEqual(saved, secret);
		assert.notEqual(cacheMarkOf('https://a.example'), mA);
	});

	it('strips URL hashes and preserves chronological delivery notes in keptLoads', async () => {
		const { noteKeptLoad, keptLoads } = await loadModules();

		assert.deepEqual(keptLoads([]), []);
		assert.deepEqual(keptLoads(['https://example.test/app.js']), [[]]);

		noteKeptLoad('https://example.test/app.js#part1', 'cache', undefined);
		noteKeptLoad('https://example.test/app.js#part2', 'network', undefined);

		const [hits, misses] = keptLoads([
			'https://example.test/app.js#other',
			'https://example.test/miss.js',
		]);
		assert.equal(hits.length, 2);
		assert.equal(hits[0][1], 'cache');
		assert.equal(hits[1][1], 'network');
		assert.deepEqual(misses, []);
	});
});
