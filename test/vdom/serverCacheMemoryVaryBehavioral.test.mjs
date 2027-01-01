import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-cache-vary-'));
	const out = join(tmpDir, 'cache.mjs');
	await esbuild.build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('MemoryCache matches pre-parsed varyPairs across single, multi, empty, and wildcard Vary', async () => {
	const cache = new mod.MemoryCache();
	try {
		// No Vary header
		const kNone = mod.MemoryCache.key(
			'https://a.test',
			false,
			'https://a.test/none',
		);
		cache.keep(
			kNone,
			new Headers({ accept: 'text/plain' }),
			new Response('ok-none', {
				status: 200,
				headers: { 'cache-control': 'max-age=60' },
			}),
			new Blob(['ok-none']),
		);
		assert.equal(
			await cache.match(kNone, new Headers({ accept: 'text/html' }))?.text(),
			'ok-none',
		);

		// Single Vary header
		const kSingle = mod.MemoryCache.key(
			'https://a.test',
			false,
			'https://a.test/single',
		);
		cache.keep(
			kSingle,
			new Headers({ 'accept-encoding': 'br' }),
			new Response('ok-br', {
				status: 200,
				headers: {
					'cache-control': 'max-age=60',
					vary: ' Accept-Encoding ',
				},
			}),
			new Blob(['ok-br']),
		);
		assert.equal(
			await cache
				.match(kSingle, new Headers({ 'accept-encoding': 'br' }))
				?.text(),
			'ok-br',
		);
		assert.equal(
			cache.match(kSingle, new Headers({ 'accept-encoding': 'gzip' })),
			null,
		);
		assert.equal(cache.match(kSingle, new Headers()), null);

		// Multi Vary header
		const kMulti = mod.MemoryCache.key(
			'https://a.test',
			false,
			'https://a.test/multi',
		);
		cache.keep(
			kMulti,
			new Headers({ 'accept-encoding': 'gzip', 'accept-language': 'en-US' }),
			new Response('ok-multi', {
				status: 200,
				headers: {
					'cache-control': 'max-age=60',
					vary: 'Accept-Language, , accept-encoding',
				},
			}),
			new Blob(['ok-multi']),
		);
		assert.equal(
			await cache
				.match(
					kMulti,
					new Headers({
						'accept-encoding': 'gzip',
						'accept-language': 'en-US',
					}),
				)
				?.text(),
			'ok-multi',
		);
		assert.equal(
			cache.match(
				kMulti,
				new Headers({ 'accept-encoding': 'br', 'accept-language': 'en-US' }),
			),
			null,
		);
		assert.equal(
			cache.match(
				kMulti,
				new Headers({ 'accept-encoding': 'gzip', 'accept-language': 'ja' }),
			),
			null,
		);

		// Empty Vary header matches any request
		const kEmpty = mod.MemoryCache.key(
			'https://a.test',
			false,
			'https://a.test/empty',
		);
		cache.keep(
			kEmpty,
			new Headers({ 'x-a': '1' }),
			new Response('ok-empty', {
				status: 200,
				headers: { 'cache-control': 'max-age=60', vary: '   ' },
			}),
			new Blob(['ok-empty']),
		);
		assert.equal(
			await cache.match(kEmpty, new Headers({ 'x-a': '2' }))?.text(),
			'ok-empty',
		);

		// Wildcard inside multi Vary never matches
		const kWild = mod.MemoryCache.key(
			'https://a.test',
			false,
			'https://a.test/wild',
		);
		cache.keep(
			kWild,
			new Headers({ 'accept-encoding': 'br' }),
			new Response('never', {
				status: 200,
				headers: {
					'cache-control': 'max-age=60',
					vary: 'Accept-Encoding, *',
				},
			}),
			new Blob(['never']),
		);
		assert.equal(
			cache.match(kWild, new Headers({ 'accept-encoding': 'br' })),
			null,
		);
	} finally {
		cache.clear();
	}
});
