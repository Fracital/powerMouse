import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { sniffCharset, documentEncoding, xmlEncoding } from './src/server/charset.ts';
				export { metaHints } from './src/server/clientHints.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const enc = (s) => new TextEncoder().encode(s);

test('charset sniffing detects BOMs, headers, and meta charset/http-equiv', async () => {
	const { sniffCharset, documentEncoding, xmlEncoding } = await loadModules();

	// BOMs take priority over Content-Type header.
	assert.equal(
		sniffCharset(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x3c]),
			'text/html; charset=iso-8859-1',
		),
		'utf-8',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xff, 0xfe, 0x3c, 0x00]), null),
		'utf-16le',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xfe, 0xff, 0x00, 0x3c]), null),
		'utf-16be',
	);

	// Content-Type header takes priority over meta tags.
	assert.equal(
		sniffCharset(
			enc('<meta charset="shift_jis">'),
			'text/html; charset=windows-1252',
		),
		'windows-1252',
	);

	// Meta charset and http-equiv (comment-free head; comment skipping is handled by prescanHead).
	assert.equal(
		sniffCharset(enc('<meta charset="shift_jis">'), null),
		'shift_jis',
	);
	assert.equal(
		sniffCharset(
			enc(
				'<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">',
			),
			null,
		),
		'iso-8859-1',
	);

	// UTF-16 declaration without BOM maps to utf-8 per Encoding Standard.
	assert.equal(documentEncoding(enc('<meta charset="utf-16">'), null), 'utf-8');
	assert.equal(
		xmlEncoding(enc('<?xml version="1.0" encoding="iso-8859-1"?><r/>'), null),
		'windows-1252',
	);
});

test('metaHints extracts accept-ch and delegate-ch directives from HTML markup', async () => {
	const { metaHints } = await loadModules();

	const empty = metaHints('<html><head><title>Plain</title></head></html>');
	assert.deepEqual(empty.accept, []);
	assert.equal(empty.delegate.size, 0);

	const html = `
		<html><head>
			<meta http-equiv="Accept-CH" content="Sec-CH-UA-Model, Sec-CH-DPR">
			<meta http-equiv="Delegate-CH" content="sec-ch-ua-full-version-list https://cdn.example.com">
		</head></html>
	`;
	const parsed = metaHints(html);
	assert.deepEqual(parsed.accept, ['sec-ch-ua-model', 'sec-ch-dpr']);
	assert.deepEqual(parsed.delegate.get('sec-ch-ua-full-version-list'), [
		'https://cdn.example.com',
	]);
});
