import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('VirtualStorage.key() cache preserves insertion order across set, overwrite, remove, and clear', async () => {
	const { VirtualStorage } = await loadModule('src/realm/environment.ts');
	const store = new VirtualStorage();

	assert.equal(store.key(0), null);
	store.setItem('a', '1');
	store.setItem('b', '2');
	assert.equal(store.key(0), 'a');
	assert.equal(store.key(1), 'b');
	assert.equal(store.key(2), null);
	assert.equal(store.key(-1), null);

	// Overwriting an existing key does not duplicate it in the cached key list.
	store.setItem('a', '10');
	assert.equal(store.length, 2);
	assert.equal(store.key(0), 'a');
	assert.equal(store.key(1), 'b');
	assert.equal(store.getItem('a'), '10');

	// Appending a new key updates the cached key list in place.
	store.setItem('c', '3');
	assert.equal(store.length, 3);
	assert.equal(store.key(2), 'c');

	// Removing invalidates and rebuilds accurately.
	store.removeItem('b');
	assert.equal(store.length, 2);
	assert.equal(store.key(0), 'a');
	assert.equal(store.key(1), 'c');
	assert.equal(store.key(2), null);

	// Clearing resets everything.
	store.clear();
	assert.equal(store.length, 0);
	assert.equal(store.key(0), null);
});
