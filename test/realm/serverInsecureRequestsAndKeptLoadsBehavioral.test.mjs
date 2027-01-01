import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('insecureRequests: tracks URLs/clients with hash stripping, disable, and postNotices', async () => {
	const { rememberUpgradeInsecure, upgradesInsecure, postNotices } =
		await loadBundle(`export * from './src/server/insecureRequests.ts';`);

	rememberUpgradeInsecure('https://app.example/doc#top', 'client-1');
	assert.equal(upgradesInsecure('client-1'), true);
	assert.equal(
		upgradesInsecure(undefined, 'https://app.example/doc#other'),
		true,
	);
	// matching by URL also memoizes the client id
	assert.equal(upgradesInsecure('client-2', 'https://app.example/doc'), true);
	assert.equal(upgradesInsecure('client-2'), true);

	// disabling removes both URL and client entries
	rememberUpgradeInsecure('https://app.example/doc', 'client-1', false);
	assert.equal(upgradesInsecure('client-1'), false);
	assert.equal(upgradesInsecure(undefined, 'https://app.example/doc'), false);

	// postNotices delivers to matching window client by referrer
	const origClients = globalThis.clients;
	const posted = [];
	globalThis.clients = {
		get: async (id) =>
			id === 'c-hit' ? { postMessage: (m) => posted.push(m) } : undefined,
		matchAll: async () => [
			{
				url: 'https://app.example/parent#h',
				postMessage: (m) => posted.push(m),
			},
		],
	};
	try {
		await postNotices([{ kind: 'blocked', url: 'http://x/' }], 'c-hit', null);
		await postNotices(
			[{ kind: 'upgraded', url: 'http://y/' }],
			undefined,
			'https://app.example/parent#other',
		);
		await postNotices([], 'c-hit', null);
		assert.equal(posted.length, 2);
	} finally {
		if (origClients === undefined) delete globalThis.clients;
		else globalThis.clients = origClients;
	}
});

test('keptLoads: noteKeptLoad strips hash, posts to window clients only, and keptLoads returns ordered arrays', async () => {
	const { noteKeptLoad, keptLoads } = await loadBundle(
		`export * from './src/server/keptLoads.ts';`,
	);

	assert.deepEqual(keptLoads([]), []);
	assert.deepEqual(keptLoads(['https://cdn.example/a.js']), [[]]);

	const origClients = globalThis.clients;
	const posted = [];
	globalThis.clients = {
		get: async (id) => ({
			type: id === 'win-1' ? 'window' : 'worker',
			postMessage: (m) => posted.push(m),
		}),
	};
	try {
		noteKeptLoad('https://cdn.example/app.js#v1', 'network', 'win-1');
		noteKeptLoad('https://cdn.example/app.js#v2', 'cache', 'worker-1');
		await new Promise((r) => setTimeout(r, 10));

		const [entries, missing] = keptLoads([
			'https://cdn.example/app.js#frag',
			'https://cdn.example/none.js',
		]);
		assert.equal(entries.length, 2);
		assert.equal(entries[0][1], 'network');
		assert.equal(entries[1][1], 'cache');
		assert.deepEqual(missing, []);
		// only window client receives the KEPT_LOAD message
		assert.equal(posted.length, 1);
	} finally {
		if (origClients === undefined) delete globalThis.clients;
		else globalThis.clients = origClients;
	}
});
