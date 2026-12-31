import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCors() {
	const outDir = join(
		tmpdir(),
		`stomp-cors-headers-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cors.mjs');
	await esbuild.build({
		entryPoints: ['src/server/cors.ts'],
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

test('server cors: unsafeHeaderNames, needsPreflight, corsCheck, exposedHeaders, and safelistedHeaders', async () => {
	const { mod, cleanup } = await loadCors();
	try {
		// unsafeHeaderNames ignores proxy headers, sorts non-safelisted names
		assert.deepEqual(
			mod.unsafeHeaderNames(
				new Headers({
					accept: 'text/plain',
					'x-b': '2',
					'x-a': '1',
					'x-internal': 'skip',
				}),
				(n) => n === 'x-internal',
			),
			['x-a', 'x-b'],
		);
		// Single safelisted value > 128 bytes becomes unsafe while shorter safelisted stays safe
		assert.deepEqual(
			mod.unsafeHeaderNames(
				new Headers({
					'accept-language': 'a'.repeat(129),
					accept: 'text/plain',
				}),
				() => false,
			),
			['accept-language'],
		);

		assert.equal(mod.needsPreflight('GET', []), false);
		assert.equal(mod.needsPreflight('POST', []), false);
		assert.equal(mod.needsPreflight('PUT', []), true);
		assert.equal(mod.needsPreflight('GET', ['x-custom']), true);

		// corsCheck
		assert.equal(
			mod.corsCheck(new Headers(), 'https://app.example', false),
			false,
		);
		assert.equal(
			mod.corsCheck(
				new Headers({ 'access-control-allow-origin': '*' }),
				'https://app.example',
				false,
			),
			true,
		);
		assert.equal(
			mod.corsCheck(
				new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-credentials': 'true',
				}),
				'https://app.example',
				true,
			),
			false,
		);
		assert.equal(
			mod.corsCheck(
				new Headers({
					'access-control-allow-origin': 'https://app.example',
					'access-control-allow-credentials': 'true',
				}),
				'https://app.example',
				true,
			),
			true,
		);

		// exposedHeaders strips set-cookie, obeys * only without credentials
		const raw = new Headers({
			'content-type': 'text/plain',
			'x-secret': 'no',
			'x-open': 'yes',
			'set-cookie': 'a=1',
			'access-control-expose-headers': 'X-Open',
		});
		const exp = mod.exposedHeaders(raw, false);
		assert.equal(exp.get('content-type'), 'text/plain');
		assert.equal(exp.get('x-open'), 'yes');
		assert.equal(exp.get('x-secret'), null);
		assert.equal(exp.get('set-cookie'), null);

		const wild = new Headers({
			'x-any': 'ok',
			'set-cookie': 'a=1',
			'access-control-expose-headers': '*',
		});
		assert.equal(mod.exposedHeaders(wild, false).get('x-any'), 'ok');
		assert.equal(mod.exposedHeaders(wild, false).get('set-cookie'), null);
		assert.equal(mod.exposedHeaders(wild, true).get('x-any'), null);

		// safelistedHeaders ignores expose-headers
		assert.deepEqual(mod.safelistedHeaders(raw), [
			['content-type', 'text/plain'],
		]);
	} finally {
		cleanup();
	}
});
