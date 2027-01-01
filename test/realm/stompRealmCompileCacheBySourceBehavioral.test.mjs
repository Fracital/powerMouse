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

test('StompRealm compileCacheBySource hits on >4KB scripts, isolates distinct sources, and clears on dispose', async () => {
	const { StompRealm } = await loadModule('src/realm/StompRealm.ts');
	const realm = new StompRealm({ backend: 'compartment' });

	const pad = '// ' + 'a'.repeat(8192) + '\n';
	const scriptA = pad + '20 + 22;';
	const scriptB = pad + '10 + 5;';

	assert.equal(realm.evaluate(scriptA), 42);
	const afterMiss = realm.stats();
	assert.equal(afterMiss.cacheMisses, 1);
	assert.equal(afterMiss.cacheHits, 0);

	assert.equal(realm.evaluate(scriptA), 42);
	assert.equal(realm.evaluate(scriptA), 42);
	const afterHits = realm.stats();
	assert.equal(afterHits.cacheHits, 2);
	assert.equal(afterHits.cacheMisses, 1);

	assert.equal(realm.evaluate(scriptB), 15);
	assert.equal(realm.evaluate(scriptA), 42);
	const afterMixed = realm.stats();
	assert.equal(afterMixed.cacheMisses, 2);
	assert.equal(afterMixed.cacheHits, 3);

	realm.dispose();
	assert.equal(realm.stats().cacheSize, 0);
});
