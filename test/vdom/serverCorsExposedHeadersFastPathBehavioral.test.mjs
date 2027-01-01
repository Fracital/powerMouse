import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/cors.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('exposedHeaders handles 1-3 inline slots, >3 Set fallback, wildcard credentials, and set-cookie filtering', async () => {
	const { exposedHeaders } = await loadModule();

	const base = new Headers({
		'content-type': 'application/json',
		'set-cookie': 'sid=1',
		'x-a': '1',
		'x-b': '2',
		'x-c': '3',
		'x-d': '4',
		'x-hidden': 'no',
		'access-control-expose-headers': 'X-A, x-b, X-A,  X-C  ',
	});
	const r3 = exposedHeaders(base, false);
	assert.equal(r3.get('content-type'), 'application/json');
	assert.equal(r3.get('set-cookie'), null);
	assert.equal(r3.get('x-a'), '1');
	assert.equal(r3.get('x-b'), '2');
	assert.equal(r3.get('x-c'), '3');
	assert.equal(r3.get('x-d'), null);
	assert.equal(r3.get('x-hidden'), null);

	// Four unique exposed headers trigger the Set fallback cleanly.
	base.set('access-control-expose-headers', 'X-A, X-B, X-C, X-D');
	const r4 = exposedHeaders(base, false);
	assert.equal(r4.get('x-d'), '4');
	assert.equal(r4.get('x-hidden'), null);

	// Wildcard exposes non-cookie headers only when credentials === false.
	base.set('access-control-expose-headers', '*');
	const starNoCred = exposedHeaders(base, false);
	assert.equal(starNoCred.get('x-hidden'), 'no');
	assert.equal(starNoCred.get('set-cookie'), null);

	const starCred = exposedHeaders(base, true);
	assert.equal(starCred.get('x-hidden'), null);
	assert.equal(starCred.get('content-type'), 'application/json');
});
