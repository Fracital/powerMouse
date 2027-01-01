import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCharset() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { sniffCharset } from './src/server/charset.ts';`,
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

test('sniffCharset headerCharset fast path matches regex semantics across quoted, spaced, multi-param, and non-ASCII headers', async () => {
	const { sniffCharset } = await loadCharset();
	const empty = new Uint8Array(0);
	const cases = [
		['text/html; charset=utf-8', 'utf-8'],
		['application/javascript; charset="UTF-8"', 'UTF-8'],
		['text/css; foo=bar; CHARSET = iso-8859-1; bar=baz', 'iso-8859-1'],
		['text/html; \t charset = "windows-1252" ; x=1', 'windows-1252'],
		['text/html; boundary=abc', null],
		['text/html; charset=', null],
		['text/html; charset=""', null],
		['text/html; charset= ; charset=utf-8', 'utf-8'],
		['text/html;\u00a0charset=latin1', 'latin1'],
		['text/html', null],
		[null, null],
	];

	for (const [header, expected] of cases) {
		assert.equal(
			sniffCharset(empty, header),
			expected,
			`mismatch for ${JSON.stringify(header)}`,
		);
	}
});
