import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('documentEncodings: remembers legacy encodings only and defaults to utf-8', async () => {
	const { rememberDocumentEncoding, documentEncodingOf } = await loadBundle(
		`export * from './src/server/documentEncodings.ts';`,
	);

	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('missing'), 'utf-8');

	rememberDocumentEncoding('c1', 'shift_jis');
	assert.equal(documentEncodingOf('c1'), 'shift_jis');

	// utf-8 and utf-16 are not stored (and clear an earlier legacy encoding)
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding('c2', 'utf-16le');
	assert.equal(documentEncodingOf('c2'), 'utf-8');
	rememberDocumentEncoding('c3', 'utf-16be');
	assert.equal(documentEncodingOf('c3'), 'utf-8');

	rememberDocumentEncoding(undefined, 'windows-1252');
	assert.equal(documentEncodingOf(undefined), 'utf-8');
});

test('charset: BOM, header, meta comment stripping, XML, script, stylesheet, and encodeShell', async () => {
	const mod = await loadBundle(`export * from './src/server/charset.ts';`);
	const enc = new TextEncoder();

	// BOM takes precedence over Content-Type
	assert.equal(
		mod.documentEncoding(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
			'text/html; charset=shift_jis',
		),
		'utf-8',
	);
	assert.equal(
		mod.documentEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), null),
		'utf-16le',
	);
	assert.equal(
		mod.documentEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61]), null),
		'utf-16be',
	);

	// commented-out meta charset is ignored; real meta charset wins
	const html =
		'<!-- <meta charset="shift_jis"> --><meta charset="windows-1252">';
	assert.equal(mod.documentEncoding(enc.encode(html), null), 'windows-1252');

	// UTF-16 label without BOM maps to utf-8; x-user-defined maps to windows-1252
	assert.equal(
		mod.documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
		'utf-8',
	);
	assert.equal(
		mod.documentEncoding(enc.encode('<meta charset="x-user-defined">'), null),
		'windows-1252',
	);

	// XML ignores HTML meta tags and honors XML declaration
	assert.equal(
		mod.xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="windows-1252"?><r/>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		mod.xmlEncoding(enc.encode('<meta charset="shift_jis"><r/>'), null),
		'utf-8',
	);

	// stylesheet @charset rule and environment fallback
	assert.equal(
		mod.stylesheetEncoding(
			enc.encode('@charset "windows-1252"; body{}'),
			null,
			'utf-8',
		),
		'windows-1252',
	);
	assert.equal(
		mod.stylesheetEncoding(
			enc.encode('@charset "utf-16"; body{}'),
			null,
			'windows-1252',
		),
		'utf-8',
	);
	assert.equal(
		mod.stylesheetEncoding(enc.encode('body{}'), null, 'windows-1252'),
		'windows-1252',
	);

	// classic script uses environment fallback; module script ignores legacy header
	assert.equal(
		mod.scriptEncoding(enc.encode('var a=1;'), null, false, 'shift_jis'),
		'shift_jis',
	);
	assert.equal(
		mod.scriptEncoding(
			enc.encode('export const a=1;'),
			'text/javascript; charset=shift_jis',
			true,
			'shift_jis',
		),
		'utf-8',
	);

	// encodeShell escapes non-ASCII for non-UTF encodings
	const escaped = new TextDecoder().decode(
		mod.encodeShell('a\u00e9b', 'windows-1252'),
	);
	assert.equal(escaped, 'a\\u00e9b');
	assert.equal(
		mod.documentContentType('text/html; charset=shift_jis', 'utf-8'),
		'text/html; charset=utf-8',
	);
});
