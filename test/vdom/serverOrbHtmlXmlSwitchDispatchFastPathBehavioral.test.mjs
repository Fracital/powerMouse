import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { orbSniff } from './src/server/orb.ts';`,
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

test('orbSniff html/xml switch dispatch handles comments, boundaries, case folding, and non-HTML', async () => {
	const { orbSniff } = await loadOrb();
	const enc = new TextEncoder();
	const htmlHeaders = new Headers({ 'content-type': 'text/html' });
	const xmlHeaders = new Headers({ 'content-type': 'application/xml' });

	const htmlCases = [
		['  <!DOCTYPE html><html>', true],
		['<!-- c1 --><!-- c2 -->\n<SCRIPT src=x>', true],
		['<!-- unterminated', false],
		['<STYLE>body{}</STYLE>', true],
		['<p>hello</p>', true],
		['<p/>', true],
		['<p', true],
		['<px>', false],
		['<body class=x>', true],
		['<br/>', true],
		['<b>hi</b>', true],
		['<nothtml>', false],
		['var x = 1;', false],
	];
	for (const [body, expected] of htmlCases) {
		assert.equal(
			orbSniff(htmlHeaders, 200, enc.encode(body)),
			expected,
			`html mismatch for ${JSON.stringify(body)}`,
		);
	}

	assert.equal(
		orbSniff(xmlHeaders, 200, enc.encode('  \t<?xml version="1.0"?>')),
		true,
	);
	assert.equal(
		orbSniff(xmlHeaders, 200, enc.encode('  \t<?XML version="1.0"?>')),
		false,
	);
	assert.equal(orbSniff(xmlHeaders, 200, enc.encode('var x = 1;')), false);
});
