import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as ir from './src/server/insecureRequests.ts';
				export * as vh from './src/server/visitedHops.ts';
				export { MIXED_CONTENT_NOTICE } from './src/transport/messages.ts';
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

test('insecureRequests remembers, promotes, clears, evicts, and posts notices', async () => {
	const { ir, MIXED_CONTENT_NOTICE } = await loadModules();

	ir.rememberUpgradeInsecure('https://uir.test/page#top', 'c1', true);
	assert.equal(ir.upgradesInsecure('c1'), true);
	assert.equal(ir.upgradesInsecure('c2', 'https://uir.test/page#other'), true);
	// Reading with c2 promoted the URL entry onto c2.
	assert.equal(ir.upgradesInsecure('c2'), true);

	// enabled = false clears both URL and client.
	ir.rememberUpgradeInsecure('https://uir.test/page', 'c1', false);
	assert.equal(ir.upgradesInsecure('c1'), false);
	assert.equal(ir.upgradesInsecure(undefined, 'https://uir.test/page'), false);

	// Bounded eviction above 512 entries.
	for (let i = 0; i < 530; i++) {
		ir.rememberUpgradeInsecure(`https://evict.test/${i}`, `u-${i}`, true);
	}
	assert.equal(ir.upgradesInsecure('u-0'), false);
	assert.equal(ir.upgradesInsecure('u-529'), true);

	// postNotices delivers via clientId and via referrer matchAll.
	const sent = [];
	const prevClients = globalThis.clients;
	globalThis.clients = {
		get: async (id) =>
			id === 'c-hit'
				? { postMessage: (m) => sent.push(['get', m]) }
				: undefined,
		matchAll: async () => [
			{
				url: 'https://ref.test/doc#frag',
				postMessage: (m) => sent.push(['match', m]),
			},
		],
	};
	try {
		const notices = [{ kind: 'blocked', url: 'http://x.test/a.js' }];
		await ir.postNotices([], 'c-hit', null);
		await ir.postNotices(notices, 'c-hit', null);
		await ir.postNotices(notices, undefined, 'https://ref.test/doc#other');
	} finally {
		globalThis.clients = prevClients;
	}
	assert.equal(sent.length, 2);
	assert.equal(sent[0][0], 'get');
	assert.equal(sent[1][0], 'match');
	assert.deepEqual(sent[0][1][MIXED_CONTENT_NOTICE], [
		{ kind: 'blocked', url: 'http://x.test/a.js' },
	]);
});

test('visitedHops handles fragment-stripped single-take, eviction, and visitedArrived validation', async () => {
	const { vh } = await loadModules();

	vh.rememberVisitedHop('https://hop.test/a#1', {
		context: { frame: 'f1', top: 't1' },
		directory: '/s/',
		nested: false,
		hops: 1,
		crossed: true,
	});
	const { at: _at1, ...taken } = vh.takeVisitedHop('https://hop.test/a#2');
	assert.equal(typeof _at1, 'number');
	assert.deepEqual(taken, {
		context: { frame: 'f1', top: 't1' },
		directory: '/s/',
		nested: false,
		hops: 1,
		crossed: true,
	});
	assert.equal(vh.takeVisitedHop('https://hop.test/a'), null);

	// visitedArrived rejects invalid payloads.
	vh.visitedArrived('https://hop.test/bad', null);
	vh.visitedArrived('https://hop.test/bad', {
		hop: { context: { frame: 'f', top: 't' }, hops: -1 },
	});
	vh.visitedArrived('https://hop.test/bad', {
		hop: { context: { frame: 'f', top: 't' }, hops: 1.5 },
	});
	vh.visitedArrived('https://hop.test/bad', {
		hop: { context: { frame: 'f' }, hops: 0 },
	});
	assert.equal(vh.takeVisitedHop('https://hop.test/bad'), null);

	// Valid visitedArrived keeps only validated optional fields.
	vh.visitedArrived('https://hop.test/ok#h', {
		hop: {
			context: { frame: 'f2', top: 't2' },
			directory: '/d/',
			nested: 'n1',
			hops: 2,
			crossed: true,
		},
	});
	const { at: _at2, ...okHop } = vh.takeVisitedHop('https://hop.test/ok');
	assert.equal(typeof _at2, 'number');
	assert.deepEqual(okHop, {
		context: { frame: 'f2', top: 't2' },
		directory: '/d/',
		nested: 'n1',
		hops: 2,
		crossed: true,
	});

	// Eviction above 256 keeps newest entries.
	for (let i = 0; i < 270; i++) {
		vh.rememberVisitedHop(`https://hop.test/e/${i}`, {
			context: { frame: 'f', top: 't' },
			hops: 0,
		});
	}
	assert.equal(vh.takeVisitedHop('https://hop.test/e/0'), null);
	assert.equal(vh.takeVisitedHop('https://hop.test/e/269')?.hops, 0);
});
