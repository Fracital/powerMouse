import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadManifest() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseLooseJson } from './src/extensions/manifest.ts';`,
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

test('parseLooseJson span-slicing fast path handles clean JSON, BOM, comments, trailing commas, and escapes', async () => {
	const { parseLooseJson } = await loadManifest();

	const cases = [
		['{"name":"ext","version":"1.0"}', { name: 'ext', version: '1.0' }],
		['\ufeff{"name":"bom"}', { name: 'bom' }],
		[
			'{"url":"https://example.com/a/*b*/c,}", "q":"a\\"b\\\\"}',
			{ url: 'https://example.com/a/*b*/c,}', q: 'a"b\\' },
		],
		[
			'{\n  // line comment\n  "a": 1, /* block\ncomment */\n  "b": [1, 2, /* trailing */ ],\n}',
			{ a: 1, b: [1, 2] },
		],
		['{"a": 1} // eof comment without newline', { a: 1 }],
		['{"a": 1} /* unterminated', { a: 1 }],
		['{"a": 1, // comment before brace\n}', { a: 1 }],
		['[]', []],
	];

	for (const [input, expected] of cases) {
		assert.deepEqual(
			parseLooseJson(input),
			expected,
			`mismatch for ${JSON.stringify(input)}`,
		);
	}

	assert.throws(() => parseLooseJson(''), SyntaxError);
	assert.throws(() => parseLooseJson('\ufeff'), SyntaxError);
	assert.throws(() => parseLooseJson('{"a": "\\'), SyntaxError);
});
