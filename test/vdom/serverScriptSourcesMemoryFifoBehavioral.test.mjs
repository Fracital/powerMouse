import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScriptSources() {
	const entry = path.resolve('src/server/scriptSources.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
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

test('scriptSources validates 9-char keys, serves slices, and handles repeated memory hits', async () => {
	const { storeScriptSource, matchScriptSourceSlice, matchScriptSource } =
		await loadScriptSources();

	// Invalid keys return null / 404
	assert.equal(await matchScriptSourceSlice('short'), null);
	assert.equal(await matchScriptSourceSlice('UPPERCASE'), null);
	assert.equal((await matchScriptSource('bad!')).status, 404);

	const key = 'abc123def';
	const body = 'function hello() { return "world"; }';
	storeScriptSource(key, new Blob([body]));

	// Full text and slice hits
	assert.equal(await matchScriptSourceSlice(key), body);
	assert.equal(await matchScriptSourceSlice(key, 9, 14), 'hello');
	assert.equal(await matchScriptSourceSlice(key, 9, 14), 'hello');

	// Out-of-bounds slices return null
	assert.equal(await matchScriptSourceSlice(key, -1, 5), null);
	assert.equal(await matchScriptSourceSlice(key, 10, 5), null);
	assert.equal(await matchScriptSourceSlice(key, 0, body.length + 1), null);

	// matchScriptSource returns 200 with no-store header
	const res = await matchScriptSource(key);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	assert.equal(await res.text(), body);

	// Replacing key updates stored content
	const updated = 'const x = 42;';
	storeScriptSource(key, new Blob([updated]));
	assert.equal(await matchScriptSourceSlice(key), updated);
});
