import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/http3/dnsHttps.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('httpsQuery encodes ASCII and UTF-8 labels, rejects bad names, and base64url encodes all lengths', async () => {
	const { httpsQuery, base64url } = await loadModule();

	const q1 = httpsQuery('cdn.example.com');
	const q2 = httpsQuery('cdn.example.com.');
	assert.deepEqual(q1, q2);
	assert.equal(q1.length, 33);
	assert.equal(q1[2], 1);
	assert.equal(q1[5], 1);
	assert.equal(q1[12], 3);
	assert.equal(q1[q1.length - 3], 65);
	assert.equal(q1[q1.length - 1], 1);

	const qUtf8 = httpsQuery('caf\u00e9.example');
	assert.equal(qUtf8[12], 5);

	for (const bad of ['', '.', 'a..b', 'a..', `${'a'.repeat(64)}.com`]) {
		assert.throws(() => httpsQuery(bad), /bad DNS name/);
	}

	assert.equal(base64url(new Uint8Array(0)), '');
	assert.equal(base64url(new Uint8Array([0xfb])), '-w');
	assert.equal(base64url(new Uint8Array([0xfb, 0xff])), '-_8');
	assert.equal(base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
});
