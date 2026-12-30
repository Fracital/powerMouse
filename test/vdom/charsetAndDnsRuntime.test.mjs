import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCharset() {
	const result = await esbuild.build({
		entryPoints: ['src/server/charset.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('charset helpers handle BOM, @charset, XML decl, and invalid labels', async () => {
	const {
		decodeText,
		documentEncoding,
		xmlEncoding,
		scriptEncoding,
		stylesheetEncoding,
		utf8ContentType,
	} = await loadCharset();

	const enc = new TextEncoder();
	assert.equal(decodeText(enc.encode('ok'), 'not-a-valid-charset'), 'ok');
	assert.equal(
		utf8ContentType('text/html; charset=ISO-8859-1'),
		'text/html; charset=utf-8',
	);
	assert.equal(
		documentEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), null),
		'utf-8',
	);
	assert.equal(
		documentEncoding(enc.encode('<meta charset="windows-1252">'), 'text/html'),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="iso-8859-1"?><r/>'),
			'application/xml',
		),
		'windows-1252',
	);
	assert.equal(
		scriptEncoding(new Uint8Array(0), 'text/javascript; charset=unknown-label'),
		'utf-8',
	);
	assert.equal(
		stylesheetEncoding(enc.encode('@charset "shift_jis"; body {}'), 'text/css'),
		'shift_jis',
	);
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "bogus-label"; body {}'),
			'text/css',
		),
		'utf-8',
	);
});
