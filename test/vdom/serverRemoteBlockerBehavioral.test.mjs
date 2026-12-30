import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-remoteblocker-entry.mjs`;
const bundle = `${outDir}server-remoteblocker.mjs`;

writeFileSync(
	entry,
	`export { serveBlocker, RemoteBlocker } from ${JSON.stringify(`${root}src/server/remoteBlocker.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { serveBlocker, RemoteBlocker } = await import(
	pathToFileURL(bundle).href
);

test('serveBlocker and RemoteBlocker exchange state, decide, socket, csp, classIds, and handle unbound', async () => {
	const unbound = new RemoteBlocker();
	assert.equal(unbound.ready, false);
	assert.equal(await unbound.settled(true, 100), false);

	let decideCalls = 0;
	const engine = {
		ready: true,
		sdkShimsEnabled: true,
		replaceOptions: [],
		settled: async () => true,
		decide: (req) => {
			decideCalls++;
			return req.url.includes('ads') ? { block: true } : null;
		},
		socket: (url, _top, kind, thirdParty) =>
			kind === 'webtransport' && thirdParty && url.includes('block'),
		cosmeticResources: () => ({ styles: [], scripts: [], exceptions: [] }),
		documentCsp: () => "default-src 'self'",
		classIds: (classes) => classes.filter((c) => c === 'ad'),
	};

	const ch = new MessageChannel();
	serveBlocker(ch.port2, () => engine);

	const remote = new RemoteBlocker();
	remote.bind(ch.port1);

	assert.equal(await remote.settled(true, 500), true);
	await new Promise((resolve) => setTimeout(resolve, 15));
	assert.equal(remote.ready, true);
	assert.equal(remote.sdkShimsEnabled, true);

	const blocked = await remote.decide({
		url: 'https://ads.example/a.js',
		sourceUrl: 'https://site.example/',
		type: 'script',
	});
	assert.deepEqual(blocked, { block: true });
	const cachedBlocked = await remote.decide({
		url: 'https://ads.example/a.js',
		sourceUrl: 'https://site.example/',
		type: 'script',
	});
	assert.deepEqual(cachedBlocked, { block: true });
	assert.equal(decideCalls, 1);

	assert.equal(
		await remote.socket(
			'https://block.example/wt',
			'https://site.example/',
			'webtransport',
			true,
		),
		true,
	);
	assert.equal(
		await remote.documentCsp('https://site.example/', null),
		"default-src 'self'",
	);
	assert.deepEqual(await remote.classIds(['ok', 'ad'], [], []), ['ad']);

	// Malformed messages ignored by serveBlocker without crashing
	ch.port1.postMessage(null);
	ch.port1.postMessage({ blocker: 'bad', args: [] });

	ch.port1.close();
	ch.port2.close();
});
