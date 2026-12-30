import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-shields-store-entry.mjs`;
const bundle = `${outDir}server-shields-store.mjs`;

writeFileSync(
	entry,
	`export { ShieldsStore } from ${JSON.stringify(`${root}src/server/shields.ts`)};
export { FP_DEFAULT_ON_SURFACES } from ${JSON.stringify(`${root}src/blocker/types.ts`)};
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

const { ShieldsStore, FP_DEFAULT_ON_SURFACES } = await import(
	pathToFileURL(bundle).href
);

test('ShieldsStore enforces defaults, overrides, onion exemption, allowHttp persistence, and seed validation', () => {
	const store = new ShieldsStore();
	const initialSeed = store.seed;
	store.set([], -1);
	assert.equal(store.seed, initialSeed);
	store.set([], 1.5);
	assert.equal(store.seed, initialSeed);

	store.set(
		[
			{
				host: '*',
				enabled: true,
				mode: 'standard',
				httpsUpgrade: 'strict',
				cookies: 'third-party',
			},
			{
				host: 'Down.Example',
				enabled: false,
				mode: 'aggressive',
				httpsUpgrade: 'strict',
				cookies: 'all',
				blockScripts: true,
				blockFingerprinting: false,
			},
			{
				host: 'custom.example',
				enabled: true,
				mode: 'aggressive',
				httpsUpgrade: 'upgrade',
				cookies: 'all',
				blockScripts: true,
				fingerprint: { canvas: true, performanceMemory: false },
			},
		],
		42,
	);
	assert.equal(store.seed, 42);

	// Default '*' applies to unknown hosts, except .onion skips HTTPS upgrades
	assert.equal(store.down('other.example'), false);
	assert.equal(store.blocks('other.example'), true);
	assert.equal(store.standard('other.example'), true);
	assert.equal(store.httpsUpgrade('other.example'), true);
	assert.equal(store.httpsOnly('other.example'), true);
	assert.equal(store.httpsUpgrade('abc.onion'), false);
	assert.equal(store.httpsOnly('abc.onion'), false);
	assert.equal(store.cookies('other.example'), 'third-party');
	assert.equal(store.blockScripts('other.example'), false);
	assert.deepEqual(
		store.fingerprintOn('other.example'),
		FP_DEFAULT_ON_SURFACES,
	);
	assert.equal(store.fingerprintConfig('other.example'), undefined);
	assert.equal(store.fingerprint('other.example'), true);

	// allowHttp persists across set() pushes
	store.allowHttp('Other.Example');
	assert.equal(store.httpsUpgrade('other.example'), false);
	assert.equal(store.httpsOnly('other.example'), false);
	store.set([
		{
			host: '*',
			enabled: true,
			mode: 'standard',
			httpsUpgrade: 'strict',
			cookies: 'third-party',
		},
		{
			host: 'Down.Example',
			enabled: false,
			mode: 'aggressive',
			httpsUpgrade: 'strict',
			cookies: 'all',
			blockScripts: true,
			blockFingerprinting: false,
		},
		{
			host: 'custom.example',
			enabled: true,
			mode: 'aggressive',
			httpsUpgrade: 'upgrade',
			cookies: 'all',
			blockScripts: true,
			fingerprint: { canvas: true, performanceMemory: false },
		},
	]);
	assert.equal(store.httpsUpgrade('other.example'), false);

	// Master toggle down disables all layers
	assert.equal(store.down('down.example'), true);
	assert.equal(store.blocks('down.example'), false);
	assert.equal(store.httpsUpgrade('down.example'), false);
	assert.equal(store.cookies('down.example'), 'allow');
	assert.equal(store.blockScripts('down.example'), false);
	assert.deepEqual(store.fingerprintConfig('down.example'), []);
	assert.equal(store.fingerprint('down.example'), false);

	// Custom entry overrides defaults and emits explicit fingerprintConfig
	assert.equal(store.standard('custom.example'), false);
	assert.equal(store.httpsUpgrade('custom.example'), true);
	assert.equal(store.httpsOnly('custom.example'), false);
	assert.equal(store.blockScripts('custom.example'), true);
	assert.equal(store.fingerprintSurface('custom.example', 'canvas'), true);
	assert.equal(
		store.fingerprintSurface('custom.example', 'performanceMemory'),
		false,
	);
	assert.deepEqual(store.fingerprintConfig('custom.example'), ['canvas']);
});
