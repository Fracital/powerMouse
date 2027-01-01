import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadShields() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { ShieldsStore } from './src/server/shields.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('ShieldsStore applies neutral defaults, wildcard defaults, per-host overrides, and master down toggle', async () => {
	const { ShieldsStore } = await loadShields();
	const store = new ShieldsStore();

	// Neutral host with no rules pushed
	assert.equal(store.down('example.com'), false);
	assert.equal(store.blocks('example.com'), true);
	assert.equal(store.standard('example.com'), false);
	assert.equal(store.httpsUpgrade('example.com'), false);
	assert.equal(store.httpsOnly('example.com'), false);
	assert.equal(store.cookies('example.com'), 'allow');
	assert.equal(store.blockScripts('example.com'), false);
	assert.equal(store.fingerprintConfig('example.com'), undefined);

	// Seed accepts valid uint32 and ignores invalid values
	store.set([], 0x1234abcd);
	assert.equal(store.seed, 0x1234abcd);
	store.set([], -1);
	assert.equal(store.seed, 0x1234abcd);
	store.set([], 1.5);
	assert.equal(store.seed, 0x1234abcd);

	// Wildcard default + host overrides
	store.set([
		{
			host: '*',
			enabled: true,
			mode: 'standard',
			httpsUpgrade: 'strict',
			cookies: 'third-party',
			blockScripts: false,
		},
		{
			host: 'ALLOW.EXAMPLE',
			enabled: true,
			mode: 'allow',
			httpsUpgrade: 'upgrade',
			cookies: 'all',
			blockScripts: true,
		},
		{
			host: 'off.example',
			enabled: false,
			mode: 'aggressive',
			httpsUpgrade: 'strict',
			cookies: 'all',
			blockScripts: true,
		},
	]);

	assert.equal(store.blocks('unknown.test'), true);
	assert.equal(store.standard('unknown.test'), true);
	assert.equal(store.httpsUpgrade('unknown.test'), true);
	assert.equal(store.httpsOnly('unknown.test'), true);
	assert.equal(store.cookies('unknown.test'), 'third-party');

	assert.equal(store.blocks('allow.example'), false);
	assert.equal(store.standard('allow.example'), false);
	assert.equal(store.httpsUpgrade('allow.example'), true);
	assert.equal(store.httpsOnly('allow.example'), false);
	assert.equal(store.cookies('allow.example'), 'all');
	assert.equal(store.blockScripts('allow.example'), true);

	assert.equal(store.down('off.example'), true);
	assert.equal(store.blocks('off.example'), false);
	assert.equal(store.httpsUpgrade('off.example'), false);
	assert.equal(store.httpsOnly('off.example'), false);
	assert.equal(store.cookies('off.example'), 'allow');
	assert.equal(store.blockScripts('off.example'), false);
	assert.deepEqual(store.fingerprintOn('off.example'), []);

	// allowHttp suppresses upgrade/strict for the host across pushes
	store.allowHttp('PLAIN.EXAMPLE');
	assert.equal(store.httpsUpgrade('plain.example'), false);
	assert.equal(store.httpsOnly('plain.example'), false);
});

test('ShieldsStore skips HTTPS upgrade for .onion hosts including trailing dots and mixed case', async () => {
	const { ShieldsStore } = await loadShields();
	const store = new ShieldsStore();

	store.set([
		{
			host: '*',
			enabled: true,
			mode: 'aggressive',
			httpsUpgrade: 'strict',
		},
	]);

	for (const onion of [
		'abc.onion',
		'abc.onion.',
		'abc.onion...',
		'ABC.ONION.',
	]) {
		assert.equal(store.httpsUpgrade(onion), false, onion);
		assert.equal(store.httpsOnly(onion), false, onion);
	}

	assert.equal(store.httpsUpgrade('notonion.'), true);
	assert.equal(store.httpsUpgrade('myonion.example'), true);
});
