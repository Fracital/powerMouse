import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('integrityLoads merges import maps first-entry-wins and strips fragments', async () => {
	const { registerIntegrityLoads, importMapIntegrity } = await load(
		'src/server/integrityLoads.ts',
	);
	const routes = new Map();
	registerIntegrityLoads({ routes });
	const handler = [...routes.values()][0];
	assert.ok(handler);

	const post = (body, clientId) =>
		handler(
			new Request('https://proxy.example/sri/importmap', {
				method: 'POST',
				body: JSON.stringify([body]),
			}),
			'/sri/importmap',
			{ clientId },
		);

	await post([['https://cdn.example/a.js#frag', 'sha256-first']], 'client-1');
	await post(
		[
			['https://cdn.example/a.js#other', 'sha256-second'],
			['https://cdn.example/b.js', 'sha384-b'],
		],
		'client-1',
	);

	assert.equal(
		importMapIntegrity('client-1', 'https://cdn.example/a.js#hash'),
		'sha256-first',
	);
	assert.equal(
		importMapIntegrity('client-1', 'https://cdn.example/b.js'),
		'sha384-b',
	);
	assert.equal(
		importMapIntegrity('client-2', 'https://cdn.example/a.js'),
		null,
	);
	assert.equal(importMapIntegrity(undefined, 'https://cdn.example/a.js'), null);

	const bad = await handler(
		new Request('https://proxy.example/sri/importmap', {
			method: 'POST',
			body: '{not-json',
		}),
		'/sri/importmap',
		{ clientId: 'client-1' },
	);
	assert.equal(bad.status, 400);
});

test('navigationHints supports peek/take, host navigation clear, and initiator single-use', async () => {
	const {
		recordNavigationHint,
		peekNavigationHint,
		takeNavigationHint,
		noteHostNavigation,
		recordNavigationInitiator,
		takeNavigationInitiator,
	} = await load('src/server/navigationHints.ts');

	const hint = {
		origin: 'https://from.example',
		activated: true,
		directory: '/stomp/abc/',
		nested: false,
		own: true,
	};
	recordNavigationHint('https://to.example/page#h1', hint);
	assert.equal(
		peekNavigationHint('https://to.example/page#h2')?.origin,
		'https://from.example',
	);
	assert.equal(
		takeNavigationHint('https://to.example/page')?.origin,
		'https://from.example',
	);
	assert.equal(peekNavigationHint('https://to.example/page'), null);

	recordNavigationHint('https://to.example/host', hint);
	noteHostNavigation('https://to.example/host');
	assert.equal(
		peekNavigationHint('https://to.example/host')?.origin,
		'https://from.example',
	);

	recordNavigationInitiator('https://to.example/next#a', {
		origin: 'https://from.example',
		client: 'client-9',
	});
	const init = takeNavigationInitiator('https://to.example/next#b');
	assert.ok(init);
	assert.equal(init.origin, 'https://from.example');
	assert.equal(takeNavigationInitiator('https://to.example/next'), null);
});
