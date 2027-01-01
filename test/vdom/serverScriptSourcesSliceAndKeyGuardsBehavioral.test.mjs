import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadScriptSources() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					LAZY_SOURCE_MIN_BYTES,
					SOURCE_ROUTE,
					storeScriptSource,
					matchScriptSource,
					matchScriptSourceSlice,
				} from './src/server/scriptSources.ts';
			`,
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
	return await import(url);
}

test('scriptSources rejects invalid keys and serves 404/null for unknown valid keys', async () => {
	const {
		LAZY_SOURCE_MIN_BYTES,
		SOURCE_ROUTE,
		storeScriptSource,
		matchScriptSource,
		matchScriptSourceSlice,
	} = await loadScriptSources();

	assert.equal(LAZY_SOURCE_MIN_BYTES, 64 * 1024);
	assert.equal(SOURCE_ROUTE, 'fsrc/');

	for (const bad of ['', 'abc', '1234567890', 'ABCDEFGHI', 'abcd_efgh']) {
		storeScriptSource(bad, new Blob(['nope']));
		assert.equal((await matchScriptSource(bad)).status, 404, bad);
		assert.equal(await matchScriptSourceSlice(bad), null, bad);
	}

	assert.equal((await matchScriptSource('zzzzzzzzz')).status, 404);
	assert.equal(await matchScriptSourceSlice('zzzzzzzzz'), null);
});

test('scriptSources stores, overwrites, and slices UTF-16 ranges with bounds checks', async () => {
	const { storeScriptSource, matchScriptSource, matchScriptSourceSlice } =
		await loadScriptSources();

	const key = 'abc123xyz';
	storeScriptSource(key, new Blob(['function one() {}']));
	storeScriptSource(key, new Blob(['function two() { return 42; }']));

	const res = await matchScriptSource(key);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
	assert.equal(res.headers.get('cache-control'), 'no-store');
	assert.equal(await res.text(), 'function two() { return 42; }');

	const [full, slice1, slice2] = await Promise.all([
		matchScriptSourceSlice(key),
		matchScriptSourceSlice(key, 9, 12),
		matchScriptSourceSlice(key, 17, 26),
	]);
	assert.equal(full, 'function two() { return 42; }');
	assert.equal(slice1, 'two');
	assert.equal(slice2, 'return 42');

	// Invalid slice bounds return null.
	assert.equal(await matchScriptSourceSlice(key, -1, 4), null);
	assert.equal(await matchScriptSourceSlice(key, 0, 999), null);
	assert.equal(await matchScriptSourceSlice(key, 5, 2), null);
	assert.equal(await matchScriptSourceSlice(key, NaN, 4), null);
	assert.equal(await matchScriptSourceSlice(key, 0, Infinity), null);
});
