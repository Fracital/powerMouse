import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadParser() {
	const src = fs.readFileSync(
		'src/inject/worker/modules/XMLHttpRequest.ts',
		'utf8',
	);
	const s = src.indexOf('\t\t\tconst headers = new Headers();');
	const e = src.indexOf('\n\t\t\tconst response = {', s);
	assert.ok(s !== -1 && e > s);
	const snippet = `export function parseRawHeaders(raw) { const xhr = {}; const nativeAllHeaders = () => raw;\n${src.slice(s, e)}\nreturn headers; }\n`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile: 'worker-xhr-headers.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('worker XHR raw header cursor parser handles multi-line, duplicates, empty lines, malformed lines, and whitespace trimming', async () => {
	const { parseRawHeaders } = await loadParser();

	assert.deepEqual([...parseRawHeaders('')], []);
	assert.deepEqual(
		[
			...parseRawHeaders(
				[
					'content-type: application/json; charset=utf-8',
					'x-dup: one',
					'x-dup:  two  ',
					':ignored-empty-name',
					'no-colon-here',
					'x-last:value',
				].join('\r\n'),
			),
		],
		[
			['content-type', 'application/json; charset=utf-8'],
			['x-dup', 'one, two'],
			['x-last', 'value'],
		],
	);

	// Trailing line without CRLF is still parsed
	assert.deepEqual(
		[...parseRawHeaders('x-only: \t hello \t')],
		[['x-only', 'hello']],
	);

	// Non-ASCII whitespace trims via fallback
	assert.deepEqual(
		[...parseRawHeaders('x-uni: \u00a0ok\u00a0\r\n')],
		[['x-uni', 'ok']],
	);
});
