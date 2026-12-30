import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-identity-states-entry.mjs`;
const bundle = `${outDir}server-identity-states.mjs`;

writeFileSync(
	entry,
	`export { identityState, identityDone } from ${JSON.stringify(`${root}src/server/identityStates.ts`)};
export { usePermissionsRemote } from ${JSON.stringify(`${root}src/server/permissions.ts`)};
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

const { identityState, identityDone, usePermissionsRemote } = await import(
	pathToFileURL(bundle).href
);

test('identityStates tracks returning accounts, auto embargo, preventSilentAccess, disconnect, and cooldown', async () => {
	const db = new Map();
	usePermissionsRemote({
		get: async (_store, key) => db.get(key),
		put: async (_store, value, key) => {
			db.set(key, value);
		},
		delete: async (_store, key) => {
			db.delete(key);
		},
		getAll: async () => [...db.values()],
		getAllKeys: async () => [...db.keys()],
		getAllFromIndex: async () => [],
		clear: async () => db.clear(),
	});

	const top = 'https://top.example';
	const rp = 'https://rp.example';
	const idp = 'https://idp.example';

	const initial = await identityState(top, rp, idp, false);
	assert.deepEqual(initial, {
		accounts: [],
		quiet: false,
		cooldown: false,
		testing: false,
	});

	// auto sign-in records account and sets quiet embargo
	await identityDone(top, rp, {
		op: 'identityDone',
		idp,
		how: 'auto',
		account: 'a1',
	});
	const afterAuto = await identityState(top, rp, idp, false);
	assert.deepEqual(afterAuto.accounts, ['a1']);
	assert.equal(afterAuto.quiet, true);

	// chosen sign-in clears quiet embargo and adds newer account
	await new Promise((resolve) => setTimeout(resolve, 5));
	await identityDone(top, rp, {
		op: 'identityDone',
		idp,
		how: 'chosen',
		account: 'a2',
	});
	const afterChosen = await identityState(top, rp, idp, true);
	assert.deepEqual(afterChosen.accounts, ['a2', 'a1']);
	assert.equal(afterChosen.quiet, false);
	assert.equal(afterChosen.testing, true);

	// preventSilentAccess sets quiet again
	await identityDone(top, rp, { op: 'identityDone', idp, how: 'prevent' });
	assert.equal((await identityState(top, rp, idp, false)).quiet, true);

	// disconnect removes account
	await identityDone(top, rp, {
		op: 'identityDone',
		idp,
		how: 'disconnected',
		account: 'a1',
	});
	assert.deepEqual((await identityState(top, rp, idp, false)).accounts, ['a2']);

	// closed chooser activates cooldown
	await identityDone(top, rp, { op: 'identityDone', idp, how: 'closed' });
	assert.equal((await identityState(top, rp, idp, false)).cooldown, true);
});
