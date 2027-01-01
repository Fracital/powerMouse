import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadClientRequests() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/clientRequests.ts';`,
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

async function loadBlobOrigins() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/blobOrigins.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-storedb',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
						path: 'stub:storeDB',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export async function openStoreDB() {
								throw new Error('no idb in node test');
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('holdRequest: aborts requests once a seen client disappears and ignores release after completion', async () => {
	const origSelf = globalThis.self;
	let liveIds = ['c1'];
	globalThis.self = {
		clients: {
			matchAll: async () => liveIds.map((id) => ({ id })),
		},
	};
	try {
		const { holdRequest } = await loadClientRequests();
		const events = [];

		// c1 is live on first sweep, so it is marked seen
		const rel1 = holdRequest('c1', () => events.push('abort-1'));
		const rel2 = holdRequest('c1', () => {
			events.push('abort-2-throw');
			throw new Error('already aborted');
		});
		holdRequest('c1', () => events.push('abort-3'));

		// release abort-1 before c1 disappears
		rel1();
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(events, []);

		// c1 disappears; a new unseen client triggers an immediate sweep
		liveIds = ['c2'];
		const relNew = holdRequest('c2', () => events.push('abort-c2'));
		await new Promise((r) => setTimeout(r, 20));

		assert.deepEqual(events, ['abort-2-throw', 'abort-3']);

		// calling release after abort is a safe no-op
		rel2();
		relNew();
	} finally {
		if (origSelf === undefined) delete globalThis.self;
		else globalThis.self = origSelf;
	}
});

test('blobOrigins: records blob/inline origins, strips hashes, handles opaque origins, and falls back without IDB', async () => {
	const mod = await loadBlobOrigins();
	const blobUrl =
		'blob:https://proxy.example/11111111-2222-3333-4444-555555555555';

	assert.equal(await mod.knownOriginOf(blobUrl), null);
	assert.equal(await mod.knownMinterOf(blobUrl), null);
	assert.equal(await mod.knownTopSiteOf(blobUrl), null);

	mod.recordBlobOrigin(
		blobUrl,
		'https://app.example',
		'minter-1',
		'https://top.example',
	);
	const origin = await mod.knownOriginOf(`${blobUrl}#section`);
	assert.equal(origin?.origin, 'https://app.example');
	assert.equal(await mod.knownMinterOf(`${blobUrl}#other`), 'minter-1');
	assert.equal(await mod.knownTopSiteOf(blobUrl), 'https://top.example');

	// inline document with opaque origin maps to URL with origin "null"
	const inlineUrl = 'https://proxy.example/stomp/inline:abc/doc';
	mod.recordInlineOrigin(`${inlineUrl}#frag`, 'null', null);
	const opaque = await mod.knownOriginOf(inlineUrl);
	assert.ok(opaque instanceof URL);
	assert.equal(opaque.origin, 'null');
	assert.equal(await mod.knownMinterOf(inlineUrl), null);
	assert.equal(await mod.knownTopSiteOf(inlineUrl), null);

	// malformed origin string returns null instead of throwing
	const badUrl = 'blob:https://proxy.example/bad-origin';
	mod.recordBlobOrigin(badUrl, 'not a url', 'minter-2');
	assert.equal(await mod.knownOriginOf(badUrl), null);
});
