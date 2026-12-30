import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-reqclients-syncfrozen-entry.mjs`;
const bundle = `${outDir}server-reqclients-syncfrozen.mjs`;

writeFileSync(
	entry,
	`export { noteRequestClients, noteBlobWorker, creatorOf, dedicatedOwnerOf, requestOwner } from ${JSON.stringify(`${root}src/server/requestClients.ts`)};
export { syncFrozen, knowSyncFrozen, learnSyncFrozen, syncSeed } from ${JSON.stringify(`${root}src/server/syncFrozen.ts`)};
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
	noteRequestClients,
	creatorOf,
	dedicatedOwnerOf,
	requestOwner,
	syncFrozen,
	knowSyncFrozen,
	learnSyncFrozen,
	syncSeed,
} = await import(pathToFileURL(bundle).href);

test('requestClients chains worker owners and excludes shared workers from dedicatedOwnerOf', () => {
	noteRequestClients('document', '', 'doc-1');
	noteRequestClients('worker', 'doc-1', 'w-1');
	noteRequestClients('worker', 'w-1', 'w-2');
	noteRequestClients('sharedworker', 'doc-1', 'sw-1');
	noteRequestClients('worker', 'sw-1', 'sw-child');

	assert.equal(creatorOf('doc-1'), undefined);
	assert.equal(creatorOf('w-1'), 'doc-1');
	assert.equal(creatorOf('w-2'), 'w-1');

	assert.equal(requestOwner('w-2'), 'doc-1');
	assert.equal(dedicatedOwnerOf('w-2'), 'doc-1');
	assert.equal(dedicatedOwnerOf('sw-1'), undefined);
	assert.equal(dedicatedOwnerOf('sw-child'), undefined);
});

test('syncFrozen learns frozen state once and builds syncSeed only when frozen', async () => {
	assert.equal(syncFrozen(), undefined);
	const cookies = {
		get: async () => [['sid', '123']],
	};
	const storage = {
		localStorage: { getAll: async () => ({ a: '1' }) },
		sessionStorage: { getAll: async () => ({ b: '2' }) },
	};

	assert.equal(
		await syncSeed(
			new URL('https://example.com/'),
			'https://example.com',
			false,
			cookies,
			storage,
		),
		undefined,
	);

	let remembered = null;
	knowSyncFrozen(
		undefined,
		async () => true,
		(value) => {
			remembered = value;
		},
	);
	await learnSyncFrozen();
	assert.equal(syncFrozen(), true);
	assert.equal(remembered, true);

	const seed = await syncSeed(
		new URL('https://example.com/'),
		'https://example.com',
		false,
		cookies,
		storage,
	);
	assert.ok(seed);
	assert.equal(seed.key, 'https://example.com');
	assert.deepEqual(seed.cookies, [['sid', '123']]);
	assert.deepEqual(seed.local, { a: '1' });
	assert.deepEqual(seed.session, { b: '2' });
});
