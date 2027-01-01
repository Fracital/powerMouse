import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadModule(rel) {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, rel)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('cacheMarks validates secret, isolates marks by site/controller, and rotates on renewCacheSecret', async () => {
	const api = loadModule('src/server/cacheMarks.ts');
	assert.equal(api.cacheMarkOf('https://a.test'), '');

	api.useCacheSecret('not-hex');
	assert.equal(api.cacheMarkOf('https://a.test'), '');

	const s1 = api.newCacheSecret();
	assert.match(s1, /^[0-9a-f]{64}$/);
	api.useCacheSecret(s1);

	assert.equal(api.cacheMarkOf(null), '');
	const mA = api.cacheMarkOf('https://a.test');
	const mA2 = api.cacheMarkOf('https://a.test', 'ctrl-1');
	const mB = api.cacheMarkOf('https://b.test');
	assert.equal(mA.length, 16);
	assert.equal(mA, api.cacheMarkOf('https://a.test'));
	assert.notEqual(mA, mA2);
	assert.notEqual(mA, mB);

	let kept = '';
	api.keepCacheSecretWith(async (val) => {
		kept = val;
	});
	await api.renewCacheSecret();
	assert.match(kept, /^[0-9a-f]{64}$/);
	assert.notEqual(api.cacheMarkOf('https://a.test'), mA);
});

test('srcdocVouches pairs vouch/claim in both orders, supports bindCalled, and records empty claim as unbound', async () => {
	const api = loadModule('src/server/srcdocVouches.ts');

	api.vouch('tok-1', { origin: 'https://a.test', top: 'https://top.test' });
	api.claim('tok-1', 'c1');
	const b1 = await api.boundClient('c1', false);
	assert.equal(b1.client.origin, 'https://a.test');
	assert.equal(b1.top, 'https://top.test');

	api.claim('tok-2', 'c2');
	const waitPromise = api.boundClient('c2', true);
	api.vouch('tok-2', { origin: 'https://b.test', top: null });
	const b2 = await waitPromise;
	assert.equal(b2.client.origin, 'https://b.test');
	assert.equal(b2.top, null);

	api.bindCalled('c3', 'https://called.test', 'https://called.test/page');
	const b3 = await api.boundClient('c3', false);
	assert.equal(b3.client.origin, 'https://called.test');
	assert.equal(b3.url, 'https://called.test/page');

	api.claim('', 'c4');
	assert.equal(await api.boundClient('c4', true), null);
});
