import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-sri-winurls-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						importMapIntegrity,
						registerIntegrityLoads,
					} from './src/server/integrityLoads.ts';
					export { addWindowRoutes, windowURL } from './src/server/windowURLs.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('integrityLoads registers importmap route, strips hashes, and preserves first-wins merge', async () => {
	const { mod, dir } = await loadModules();
	try {
		const router = { routes: new Map() };
		mod.registerIntegrityLoads(router);
		assert.equal(router.routes.size, 1);
		const handler = [...router.routes.values()][0];

		// Bad JSON -> 400.
		const badRes = await handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: '{not-json',
			}),
			'',
			{ clientId: 'c1' },
		);
		assert.equal(badRes.status, 400);

		// Missing clientId or non-array -> 200 false.
		const noClient = await handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([[['https://a.test/m.js', 'sha256-aaa']]]),
			}),
			'',
			{},
		);
		assert.equal(await noClient.json(), false);

		// Empty array -> 200 true.
		const emptyRes = await handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([[]]),
			}),
			'',
			{ clientId: 'c1' },
		);
		assert.equal(await emptyRes.json(), true);

		// Store entries with fragment, then attempt overwrite (first wins).
		await handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([
					[
						['https://a.test/m.js#v1', 'sha256-first'],
						['bad', 123],
					],
				]),
			}),
			'',
			{ clientId: 'c1' },
		);
		await handler(
			new Request('https://proxy.test/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([
					[
						['https://a.test/m.js#v2', 'sha256-second'],
						['https://a.test/n.js', 'sha384-n'],
					],
				]),
			}),
			'',
			{ clientId: 'c1' },
		);

		assert.equal(
			mod.importMapIntegrity('c1', 'https://a.test/m.js#other'),
			'sha256-first',
		);
		assert.equal(
			mod.importMapIntegrity('c1', 'https://a.test/n.js'),
			'sha384-n',
		);
		assert.equal(mod.importMapIntegrity('c2', 'https://a.test/m.js'), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('windowURL skips non-routed schemes, caches hits, and resets cache on reader registration', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.windowURL(''), null);
		assert.equal(mod.windowURL('https://proxy.test/stomp/r/1'), null);

		let calls = 0;
		const r1 = (url) => {
			calls++;
			if (url.startsWith('https://proxy.test/d1/')) {
				return 'https://real1.example/page';
			}
			if (url.startsWith('https://proxy.test/bad/')) {
				return 'not a valid url';
			}
			return undefined;
		};
		mod.addWindowRoutes('/d1/', r1);

		assert.equal(mod.windowURL('about:blank'), null);
		assert.equal(mod.windowURL('blob:https://proxy.test/1'), null);
		assert.equal(calls, 0);

		const u1 = mod.windowURL('https://proxy.test/d1/a');
		const u2 = mod.windowURL('https://proxy.test/d1/a');
		assert.equal(u1?.href, 'https://real1.example/page');
		assert.equal(u1, u2);
		assert.equal(calls, 1);
		assert.equal(mod.windowURL('https://proxy.test/bad/x'), null);

		// Adding another reader clears cache so new reader is consulted.
		mod.addWindowRoutes('/d2/', (url) =>
			url.startsWith('https://proxy.test/d2/')
				? 'https://real2.example/'
				: undefined,
		);
		assert.equal(
			mod.windowURL('https://proxy.test/d2/b')?.href,
			'https://real2.example/',
		);
		assert.equal(
			mod.windowURL('https://proxy.test/d1/a')?.href,
			'https://real1.example/page',
		);
		assert.equal(calls, 4);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
