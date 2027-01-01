import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { importMapIntegrity, registerIntegrityLoads } = await loadModule(
	'src/server/integrityLoads.ts',
);
const { recordCrossedMedia, mediaCrossed, registerMediaLoads } =
	await loadModule('src/server/mediaLoads.ts');

describe('src/server/integrityLoads', () => {
	test('registers /sri/importmap, keeps first integrity per URL, and strips fragments', async () => {
		const router = { routes: new Map() };
		registerIntegrityLoads(router);
		assert.equal(router.routes.size, 1);
		const handler = [...router.routes.values()][0];

		assert.equal(importMapIntegrity('c-1', 'https://a.example/m.js'), null);

		const badRes = await handler(
			new Request('https://proxy.example/sri/importmap', {
				method: 'POST',
				body: '{bad json',
			}),
			'/sri/importmap',
			{ clientId: 'c-1' },
		);
		assert.equal(badRes.status, 400);

		const okRes = await handler(
			new Request('https://proxy.example/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([
					[
						['https://a.example/m.js#frag', 'sha256-first'],
						['https://a.example/m.js', 'sha256-ignored'],
						['', 'sha256-empty'],
						['https://a.example/bad.js', 123],
					],
				]),
			}),
			'/sri/importmap',
			{ clientId: 'c-1' },
		);
		assert.equal(okRes.status, 200);
		assert.equal(
			importMapIntegrity('c-1', 'https://a.example/m.js#other'),
			'sha256-first',
		);
		assert.equal(importMapIntegrity('c-1', 'https://a.example/bad.js'), null);
		assert.equal(importMapIntegrity('c-2', 'https://a.example/m.js'), null);
	});
});

describe('src/server/mediaLoads', () => {
	test('tracks crossed media URLs with fragment stripping and registers /media/crossed route', async () => {
		const router = { routes: new Map() };
		registerMediaLoads(router);
		assert.equal(router.routes.size, 1);

		const url = 'https://proxy.example/stomp/k/media/https://a.example/v.mp4';
		assert.equal(await mediaCrossed(url), false);
		await recordCrossedMedia(`${url}#t=10`);
		assert.equal(await mediaCrossed(url), true);
		assert.equal(await mediaCrossed(`${url}#t=20`), true);
		assert.equal(
			await mediaCrossed('https://proxy.example/stomp/k/media/other.mp4'),
			false,
		);
	});
});
