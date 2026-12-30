import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const cacheMarksMod = await loadTsModule('src/server/cacheMarks.ts');
const vouchesMod = await loadTsModule('src/server/srcdocVouches.ts');

test('cacheMarks generates secrets, keeps deterministic marks per site+controller, and renews cleanly', async () => {
	assert.equal(cacheMarksMod.CACHE_SECRET_KEY, 'cacheMarkSecret');

	const secret = cacheMarksMod.newCacheSecret();
	assert.equal(typeof secret, 'string');
	assert.ok(secret.length >= 16);

	cacheMarksMod.useCacheSecret(secret);
	const m1 = cacheMarksMod.cacheMarkOf('https://a.example', 'ctrl-1');
	const m2 = cacheMarksMod.cacheMarkOf('https://a.example', 'ctrl-1');
	const m3 = cacheMarksMod.cacheMarkOf('https://b.example', 'ctrl-1');
	const m4 = cacheMarksMod.cacheMarkOf('https://a.example', 'ctrl-2');
	assert.equal(m1, m2);
	assert.notEqual(m1, m3);
	assert.notEqual(m1, m4);
	assert.equal(cacheMarksMod.cacheMarkOf(null, 'ctrl-1'), '');

	let persisted = null;
	cacheMarksMod.keepCacheSecretWith(async (val) => {
		persisted = val;
	});
	await cacheMarksMod.renewCacheSecret();
	assert.equal(typeof persisted, 'string');
	assert.notEqual(persisted, secret);
	const afterRenew = cacheMarksMod.cacheMarkOf('https://a.example', 'ctrl-1');
	assert.notEqual(afterRenew, m1);
});

test('srcdocVouches vouch/claim binds token once and boundClient returns entry', async () => {
	vouchesMod.vouch('tok-1', {
		origin: 'https://a.example',
		top: 'https://a.example',
	});
	vouchesMod.claim('tok-1', 'client-vouch-1');
	const found = await vouchesMod.boundClient('client-vouch-1', false);
	assert.ok(found !== null);
	assert.equal(found.client.origin, 'https://a.example');
	assert.equal(found.top, 'https://a.example');

	const missing = await vouchesMod.boundClient('client-unknown', false);
	assert.equal(missing, null);
});
