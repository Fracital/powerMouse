import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHsts() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHsts } from './src/server/hsts.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('parseHsts parses standard, max-age=0, includeSubDomains, clamping, and quoted directives', async () => {
	const { parseHsts } = await loadHsts();
	const YEAR = 86400 * 365;

	assert.equal(parseHsts(null), null);
	assert.deepEqual(parseHsts('max-age=31536000'), {
		maxAge: YEAR,
		includeSubDomains: false,
	});
	assert.deepEqual(parseHsts('max-age=0'), {
		maxAge: 0,
		includeSubDomains: false,
	});
	assert.deepEqual(
		parseHsts(' ; Max-Age = "3600" ; ; INCLUDEsubDOMAINS ; preload ; '),
		{
			maxAge: 3600,
			includeSubDomains: true,
		},
	);
	assert.deepEqual(parseHsts('max-age="\\1\\2\\3"; extra="a\\"b"'), {
		maxAge: 123,
		includeSubDomains: false,
	});
	// Capped at 1 year
	assert.deepEqual(parseHsts('max-age=999999999'), {
		maxAge: YEAR,
		includeSubDomains: false,
	});
});

test('parseHsts rejects missing, duplicate, non-digit, valued includeSubDomains, and malformed fields', async () => {
	const { parseHsts } = await loadHsts();

	assert.equal(parseHsts(''), null);
	assert.equal(parseHsts('includeSubDomains'), null);
	assert.equal(parseHsts('max-age=10; max-age=20'), null);
	assert.equal(parseHsts('max-age=10, max-age=20'), null);
	assert.equal(parseHsts('max-age=-1'), null);
	assert.equal(parseHsts('max-age=12.5'), null);
	assert.equal(parseHsts('max-age=abc'), null);
	assert.equal(parseHsts('max-age='), null);
	assert.equal(parseHsts('max-age'), null);
	assert.equal(
		parseHsts('max-age=10; includeSubDomains; includeSubDomains'),
		null,
	);
	assert.equal(parseHsts('max-age=10; includeSubDomains=true'), null);
	assert.equal(parseHsts('bad name=1; max-age=10'), null);
	assert.equal(parseHsts('max-age=10; x=bad value'), null);
	assert.equal(parseHsts('max-age="10'), null);
});
