import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHintNames() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseAcceptCH } from './src/server/hintNames.ts';`,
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

test('parseAcceptCH fast path and cache match reference behavior and isolate caller mutations', async () => {
	const { parseAcceptCH } = await loadHintNames();

	const header =
		'Sec-CH-UA, Sec-CH-UA-Mobile; foo=1, Sec-CH-UA-Platform, unknown-hint, sec-ch-ua, dpr';
	const expected = [
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'sec-ch-ua-platform',
		'dpr',
	];

	const first = parseAcceptCH(header);
	assert.deepEqual(first, expected);
	// Caller mutation must not corrupt cached result.
	first.push('mutated');
	assert.deepEqual(parseAcceptCH(header), expected);

	assert.deepEqual(parseAcceptCH(''), []);
	assert.deepEqual(parseAcceptCH('   \t  '), []);
	assert.equal(parseAcceptCH('sec-ch-ua, bad token'), null);
	assert.equal(parseAcceptCH('sec-ch-ua, bad token'), null);
	assert.equal(parseAcceptCH('sec-ch-ua, '), null);
	assert.deepEqual(parseAcceptCH('\u00a0Sec-CH-DPR\u00a0'), ['sec-ch-dpr']);
});
