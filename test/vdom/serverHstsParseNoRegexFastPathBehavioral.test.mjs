import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/hsts.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parseHsts handles tokens, quoted escapes, unknown directives, and malformed quotes', async () => {
	const { parseHsts } = await loadModule();

	assert.equal(parseHsts(null), null);
	assert.equal(parseHsts(''), null);
	assert.deepEqual(parseHsts('max-age=31536000; includeSubDomains; preload'), {
		maxAge: 31536000,
		includeSubDomains: true,
	});
	assert.deepEqual(
		parseHsts('  MAX-AGE = "3\\1536000" ; ; INCLUDESUBDOMAINS '),
		{
			maxAge: 31536000,
			includeSubDomains: true,
		},
	);
	assert.deepEqual(parseHsts('max-age=9999999999'), {
		maxAge: 31536000,
		includeSubDomains: false,
	});
	assert.deepEqual(parseHsts('max-age=600; foo="bar baz"; qux=123'), {
		maxAge: 600,
		includeSubDomains: false,
	});
	assert.equal(parseHsts('max-age="315"36"'), null);
	assert.equal(parseHsts('max-age="315\\"'), null);
	assert.equal(parseHsts('max-age=1; max-age=2'), null);
	assert.equal(parseHsts('max-age=1; includeSubDomains=1'), null);
	assert.equal(parseHsts('max-age=1, max-age=2'), null);
	assert.equal(parseHsts('includeSubDomains'), null);
	assert.equal(parseHsts('max-age=abc'), null);
});
