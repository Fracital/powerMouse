import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadStompRealm() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { StompRealm } from './src/realm/StompRealm.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.StompRealm;
}

test('StompRealm prelowered script and Function caches return consistent results across repeated hits', async () => {
	const StompRealm = await loadStompRealm();
	const realm = new StompRealm({
		url: 'https://example.com/',
		prelowerCompartment: true,
	});

	// Repeated evaluate calls hit SHARED_PRELOWERED_FN_CACHE.
	assert.equal(realm.evaluate('1 + 2'), 3);
	assert.equal(realm.evaluate('1 + 2'), 3);
	assert.equal(realm.evaluate('var __w742 = 40; __w742 + 2;'), 42);
	assert.equal(realm.evaluate('__w742 + 10'), 50);

	// Repeated compartment Function calls hit compartmentFnCache.
	const fn1 = realm.evaluate('new Function("a", "b", "return a * b;")');
	const fn2 = realm.evaluate('new Function("a", "b", "return a * b;")');
	assert.equal(fn1(6, 7), 42);
	assert.equal(fn2(8, 9), 72);
});
