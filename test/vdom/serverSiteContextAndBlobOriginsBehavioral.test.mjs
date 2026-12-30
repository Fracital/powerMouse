import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-sitecontext-bloborigins-entry.mjs`;
const bundle = `${outDir}server-sitecontext-bloborigins.mjs`;

writeFileSync(
	entry,
	`export { recordBlobOrigin, recordInlineOrigin, knownMinterOf, knownTopSiteOf, knownOriginOf } from ${JSON.stringify(`${root}src/server/blobOrigins.ts`)};
export { contextDeparture, contextArrived } from ${JSON.stringify(`${root}src/server/siteContext.ts`)};
export { upgradesInsecure } from ${JSON.stringify(`${root}src/server/insecureRequests.ts`)};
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
	recordBlobOrigin,
	recordInlineOrigin,
	knownMinterOf,
	knownTopSiteOf,
	knownOriginOf,
	contextDeparture,
	contextArrived,
	upgradesInsecure,
} = await import(pathToFileURL(bundle).href);

test('blobOrigins keeps blob and inline origins, top sites, minters, and opaque null origins', async () => {
	assert.equal(await knownOriginOf('blob:https://host.example/missing'), null);

	recordBlobOrigin(
		'blob:https://host.example/1',
		'https://app.example',
		'client-1',
		'https://top.example',
	);
	assert.equal(
		(await knownOriginOf('blob:https://host.example/1#frag'))?.origin,
		'https://app.example',
	);
	assert.equal(await knownMinterOf('blob:https://host.example/1'), 'client-1');
	assert.equal(
		await knownTopSiteOf('blob:https://host.example/1'),
		'https://top.example',
	);

	recordInlineOrigin('https://host.example/inline:tok/a#hash', 'null', null);
	assert.equal(
		(await knownOriginOf('https://host.example/inline:tok/a'))?.origin,
		'null',
	);
	assert.equal(await knownMinterOf('https://host.example/inline:tok/a'), null);
	assert.equal(await knownTopSiteOf('https://host.example/inline:tok/a'), null);
});

test('siteContext propagates upgradeInsecure from arriving context and departs cleanly', async () => {
	assert.equal(
		await contextDeparture('https://host.example/unknown', null, '/stomp/1/'),
		undefined,
	);
	contextArrived(
		{ upgradeInsecure: true },
		'https://host.example/ref#h',
		'/stomp/1/',
		false,
	);
	assert.equal(upgradesInsecure(undefined, 'https://host.example/ref'), true);

	const departed = await contextDeparture(
		'https://host.example/ref',
		null,
		'/stomp/1/',
	);
	assert.equal(departed?.upgradeInsecure, true);
});
