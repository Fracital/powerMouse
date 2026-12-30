import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-kept-integrity-loads-entry.mjs`;
const bundle = `${outDir}server-kept-integrity-loads.mjs`;

writeFileSync(
	entry,
	`export { noteKeptLoad, keptLoads, registerKeptLoads } from ${JSON.stringify(`${root}src/server/keptLoads.ts`)};
export { importMapIntegrity, registerIntegrityLoads } from ${JSON.stringify(`${root}src/server/integrityLoads.ts`)};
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

const {
	noteKeptLoad,
	keptLoads,
	registerKeptLoads,
	importMapIntegrity,
	registerIntegrityLoads,
} = await import(pathToFileURL(bundle).href);

test('keptLoads notes deliveries by hash-stripped URL and serves registered route', async () => {
	assert.deepEqual(keptLoads([]), []);
	assert.deepEqual(keptLoads(['https://host.example/unknown']), [[]]);

	noteKeptLoad('https://host.example/a.js#frag', 'cache', undefined);
	noteKeptLoad('https://host.example/a.js', 'network', undefined);
	const got = keptLoads([
		'https://host.example/a.js#other',
		'https://host.example/missing.js',
	]);
	assert.equal(got[0].length, 2);
	assert.equal(got[0][0][1], 'cache');
	assert.equal(got[0][1][1], 'network');
	assert.deepEqual(got[1], []);

	const router = { routes: new Map() };
	registerKeptLoads(router);
	const handler = [...router.routes.values()][0];
	const res = await handler(
		new Request('https://host.example/timing/kept', {
			method: 'POST',
			body: JSON.stringify([['https://host.example/a.js']]),
		}),
	);
	assert.equal(res.status, 200);
	const body = await res.json();
	assert.equal(body[0].length, 2);
});

test('integrityLoads merges import map integrity with first-entry-wins and strips fragments', async () => {
	const router = { routes: new Map() };
	registerIntegrityLoads(router);
	const handler = [...router.routes.values()][0];

	assert.equal(importMapIntegrity('c1', 'https://cdn.example/mod.js'), null);

	// Invalid JSON returns 400
	const bad = await handler(
		new Request('https://host.example/sri/importmap', {
			method: 'POST',
			body: '{invalid',
		}),
		'/sri/importmap',
		{ clientId: 'c1' },
	);
	assert.equal(bad.status, 400);

	// Missing clientId returns 200 false
	const noClient = await handler(
		new Request('https://host.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([[['https://cdn.example/mod.js', 'sha256-aaa']]]),
		}),
		'/sri/importmap',
		{},
	);
	assert.equal(await noClient.json(), false);

	// Valid registration + malformed entries ignored
	const ok = await handler(
		new Request('https://host.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([
				[
					['https://cdn.example/mod.js#v1', 'sha256-first'],
					['', 'sha256-empty'],
					['bad-entry'],
				],
			]),
		}),
		'/sri/importmap',
		{ clientId: 'c1' },
	);
	assert.equal(await ok.json(), true);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/mod.js#v2'),
		'sha256-first',
	);

	// Later map cannot overwrite existing module URL entry
	await handler(
		new Request('https://host.example/sri/importmap', {
			method: 'POST',
			body: JSON.stringify([
				[
					['https://cdn.example/mod.js', 'sha256-second'],
					['https://cdn.example/new.js', 'sha384-new'],
				],
			]),
		}),
		'/sri/importmap',
		{ clientId: 'c1' },
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/mod.js'),
		'sha256-first',
	);
	assert.equal(
		importMapIntegrity('c1', 'https://cdn.example/new.js'),
		'sha384-new',
	);
});
