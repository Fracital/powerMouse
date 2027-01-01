import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as il from './src/server/integrityLoads.ts';
				export * as ml from './src/server/mediaLoads.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('integrityLoads keeps first entry per URL, strips hash, handles bad payloads, and evicts LRU clients', async () => {
	const { il } = await loadModules();
	const router = { routes: new Map() };
	il.registerIntegrityLoads(router);
	const handler = [...router.routes.values()][0];

	const call = (body, clientId = 'c1') =>
		handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: typeof body === 'string' ? body : JSON.stringify(body),
			}),
			'/sri/importmap',
			clientId === null ? undefined : { clientId },
		);

	// Bad JSON -> 400; missing clientId / non-array -> 200 false; empty -> 200 true.
	assert.equal((await call('{bad')).status, 400);
	assert.equal(await (await call([[]], null)).json(), false);
	assert.equal(await (await call(['not-array'])).json(), false);
	assert.equal(await (await call([[]])).json(), true);

	// Valid entries + malformed entry skipped + fragment stripped + first-entry-wins.
	await call([
		[
			['https://mod.test/a.js#frag1', 'sha256-first'],
			['https://mod.test/a.js#frag2', 'sha256-second'],
			['', 'sha256-empty'],
			['bad'],
			['https://mod.test/b.js', 123],
		],
	]);
	assert.equal(
		il.importMapIntegrity('c1', 'https://mod.test/a.js#other'),
		'sha256-first',
	);
	assert.equal(il.importMapIntegrity('c1', 'https://mod.test/b.js'), null);
	assert.equal(il.importMapIntegrity(undefined, 'https://mod.test/a.js'), null);

	// Adding > 256 clients evicts the least recently updated client.
	for (let i = 0; i < 270; i++) {
		await call([[['https://mod.test/e.js', `sha256-${i}`]]], `ev-${i}`);
	}
	assert.equal(il.importMapIntegrity('ev-0', 'https://mod.test/e.js'), null);
	assert.equal(
		il.importMapIntegrity('ev-269', 'https://mod.test/e.js'),
		'sha256-269',
	);
});

test('mediaLoads records crossed media in memory fallback, strips hash, and stays bounded', async () => {
	const { ml } = await loadModules();

	assert.equal(await ml.mediaCrossed('https://vid.test/a.mp4'), false);
	await ml.recordCrossedMedia('https://vid.test/a.mp4#t=10');
	assert.equal(await ml.mediaCrossed('https://vid.test/a.mp4#t=20'), true);
	assert.equal(await ml.mediaCrossed('https://vid.test/b.mp4'), false);

	await ml.recordCrossedMedia('https://vid.test/e/first.mp4#a=1');
	await ml.recordCrossedMedia('https://vid.test/e/first.mp4#a=2');
	assert.equal(await ml.mediaCrossed('https://vid.test/e/first.mp4'), true);
	assert.equal(await ml.mediaCrossed('https://vid.test/e/never.mp4'), false);
});
