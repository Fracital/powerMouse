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

test('StompRealm prelowered cache fast path evaluates repeatedly across compartment realms', async () => {
	const { StompRealm } = await loadModule('src/realm/StompRealm.ts');
	const realm = new StompRealm({ backend: 'compartment' });

	const script =
		'var x = 20; function compute(n) { return x + n; } compute(22);';
	assert.equal(realm.evaluate(script), 42);
	assert.equal(realm.evaluate(script), 42);

	// Second compartment realm hits the shared prelowered fn cache directly.
	const realm2 = new StompRealm({ backend: 'compartment' });
	assert.equal(realm2.evaluate(script), 42);

	// Distinct script never collides.
	const other = 'var x = 10; function compute(n) { return x + n; } compute(5);';
	assert.equal(realm.evaluate(other), 15);
	assert.equal(realm.evaluate(script), 42);
	assert.equal(realm2.evaluate(other), 15);
});
