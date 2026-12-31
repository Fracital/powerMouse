import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCharset() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { documentEncoding, sniffCharset } from './src/server/charset.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

const enc = new TextEncoder();

test('sniffCharset and documentEncoding ignore meta tags inside HTML comments', async () => {
	const { documentEncoding, sniffCharset } = await loadCharset();

	// Commented-out meta charset must be ignored.
	assert.equal(
		sniffCharset(
			enc.encode('<!-- <meta charset="iso-8859-1"> --><p>hi</p>'),
			'text/html',
		),
		null,
	);
	assert.equal(
		documentEncoding(
			enc.encode('<!-- <meta charset="iso-8859-1"> --><p>hi</p>'),
			'text/html',
		),
		'utf-8',
	);

	// Commented-out http-equiv meta is ignored while a following real meta wins.
	assert.equal(
		sniffCharset(
			enc.encode(
				'<!-- <meta http-equiv="content-type" content="text/html; charset=iso-8859-1"> --><meta charset="windows-1252">',
			),
			'text/html',
		),
		'windows-1252',
	);

	// Unclosed HTML comment hides subsequent meta tags in the prescan window.
	assert.equal(
		sniffCharset(
			enc.encode('<!-- unclosed <meta charset="iso-8859-1">'),
			'text/html',
		),
		null,
	);

	// Plain uncommented meta charset still works normally.
	assert.equal(
		documentEncoding(enc.encode('<meta charset="iso-8859-1">'), 'text/html'),
		'windows-1252',
	);
});
