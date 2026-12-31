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
		`stomp-cors-preflight-test-${process.pid}-${Date.now()}`,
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

test('server cors: timingAllowed, preflightAllows/preflightCached, and credentials wildcard guards', async () => {
	const { mod, cleanup } = await loadCors();
	try {
		// timingAllowed
		assert.equal(mod.timingAllowed(new Headers(), 'https://a.example'), false);
		assert.equal(
			mod.timingAllowed(
				new Headers({ 'timing-allow-origin': '*' }),
				'https://a.example',
			),
			true,
		);
		assert.equal(
			mod.timingAllowed(
				new Headers({
					'timing-allow-origin': 'https://b.example, https://a.example',
				}),
				'https://a.example',
			),
			true,
		);
		assert.equal(
			mod.timingAllowed(
				new Headers({ 'timing-allow-origin': 'https://b.example' }),
				'https://a.example',
			),
			false,
		);

		const origin = 'https://app.example';
		const url = 'https://api.example/data';
		assert.equal(
			mod.preflightCached(origin, url, false, 'PUT', ['x-tok']),
			false,
		);

		// Wildcard method/header allowed without credentials, except authorization
		const ok = mod.preflightAllows(
			{
				status: 200,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-methods': '*',
					'access-control-allow-headers': '*',
					'access-control-max-age': '60',
				}),
			},
			origin,
			url,
			false,
			'PUT',
			['x-tok'],
			'part-1',
		);
		assert.equal(ok, true);
		assert.equal(
			mod.preflightCached(origin, url, false, 'DELETE', ['x-other'], 'part-1'),
			true,
		);
		// Different partition is isolated
		assert.equal(
			mod.preflightCached(origin, url, false, 'DELETE', ['x-other'], 'part-2'),
			false,
		);
		// authorization is never covered by Access-Control-Allow-Headers: *
		assert.equal(
			mod.preflightCached(
				origin,
				url,
				false,
				'GET',
				['authorization'],
				'part-1',
			),
			false,
		);

		// With credentials, wildcard allow-origin/methods/headers are denied
		const credDenied = mod.preflightAllows(
			{
				status: 200,
				headers: new Headers({
					'access-control-allow-origin': '*',
					'access-control-allow-credentials': 'true',
					'access-control-allow-methods': '*',
				}),
			},
			origin,
			url,
			true,
			'PUT',
			[],
		);
		assert.equal(credDenied, false);
	} finally {
		cleanup();
	}
});
