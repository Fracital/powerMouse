import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadShields() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/server/shields.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('ShieldsStore disables HTTPS upgrade and httpsOnly for .onion hosts with trailing dots', async () => {
	const { ShieldsStore } = await loadShields();
	const store = new ShieldsStore();
	store.set([
		{
			host: '*',
			enabled: true,
			httpsUpgrade: 'strict',
		},
	]);

	assert.equal(store.httpsUpgrade('example.com'), true);
	assert.equal(store.httpsOnly('example.com'), true);

	assert.equal(store.httpsUpgrade('abc.onion'), false);
	assert.equal(store.httpsUpgrade('abc.onion.'), false);
	assert.equal(store.httpsUpgrade('ABC.ONION..'), false);
	assert.equal(store.httpsOnly('abc.onion.'), false);

	assert.equal(store.httpsUpgrade('notonion.'), true);
	assert.equal(store.httpsOnly('notonion.'), true);
});
