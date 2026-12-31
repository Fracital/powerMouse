import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCache() {
	const outDir = join(
		tmpdir(),
		`stomp-cache-range-val-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cache.mjs');
	await esbuild.build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server cache: byteRange, alwaysRevalidated, hasValidator, and credentialsKey', async () => {
	const { mod, cleanup } = await loadCache();
	try {
		// byteRange null / non-200 / invalid range / valid partial 206
		assert.equal(await mod.byteRange(new Response('abcdef'), null), null);
		assert.equal(
			await mod.byteRange(new Response('abcdef', { status: 206 }), 'bytes=0-2'),
			null,
		);
		assert.equal(
			await mod.byteRange(new Response('abcdef'), 'bytes=99-100'),
			null,
		);
		const partial = await mod.byteRange(
			new Response('0123456789', {
				status: 200,
				headers: { 'content-type': 'text/plain' },
			}),
			'bytes=2-5',
		);
		assert.ok(partial);
		assert.equal(partial.status, 206);
		assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
		assert.equal(partial.headers.get('content-length'), '4');
		assert.equal(await partial.text(), '2345');

		// alwaysRevalidated
		assert.equal(mod.alwaysRevalidated(new Headers()), false);
		assert.equal(
			mod.alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
			true,
		);
		assert.equal(
			mod.alwaysRevalidated(
				new Headers({ 'cache-control': 'no-cache="set-cookie"' }),
			),
			false,
		);
		assert.equal(
			mod.alwaysRevalidated(new Headers({ pragma: 'no-cache' })),
			true,
		);

		// hasValidator
		assert.equal(mod.hasValidator(200, new Headers()), false);
		assert.equal(mod.hasValidator(200, new Headers({ etag: '"v1"' })), true);
		assert.equal(
			mod.hasValidator(
				200,
				new Headers({ 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' }),
			),
			true,
		);
		assert.equal(mod.hasValidator(404, new Headers({ etag: '"v1"' })), false);

		// credentialsKey
		assert.equal(mod.credentialsKey(new Headers()), '');
		const k1 = mod.credentialsKey(new Headers({ cookie: 'a=1' }));
		const k2 = mod.credentialsKey(new Headers({ cookie: 'a=1' }));
		const k3 = mod.credentialsKey(new Headers({ cookie: 'a=2' }));
		const k4 = mod.credentialsKey(new Headers({ authorization: 'Bearer tok' }));
		assert.equal(k1.length > 0, true);
		assert.equal(k1, k2);
		assert.notEqual(k1, k3);
		assert.notEqual(k1, k4);
	} finally {
		cleanup();
	}
});
