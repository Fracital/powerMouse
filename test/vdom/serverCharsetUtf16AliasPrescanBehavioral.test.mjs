import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCharset() {
	const built = await esbuild.build({
		entryPoints: ['src/server/charset.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('documentEncoding maps non-utf-16-prefixed UTF-16 aliases without BOM to utf-8', async () => {
	const { documentEncoding } = await loadCharset();
	const encoder = new TextEncoder();

	for (const alias of [
		'ucs-2',
		'unicode',
		'csunicode',
		'iso-10646-ucs-2',
		'utf-16',
		'utf-16le',
		'utf-16be',
	]) {
		const html = encoder.encode(`<meta charset="${alias}">`);
		assert.equal(
			documentEncoding(html, 'text/html'),
			'utf-8',
			`meta charset="${alias}" without BOM should decode as utf-8`,
		);
		assert.equal(
			documentEncoding(
				encoder.encode('<p>hi</p>'),
				`text/html; charset=${alias}`,
			),
			'utf-8',
			`Content-Type charset=${alias} without BOM should decode as utf-8`,
		);
	}

	// With a BOM, UTF-16LE and UTF-16BE remain utf-16le / utf-16be.
	const leBom = new Uint8Array([
		0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00, 0x3e, 0x00,
	]);
	const beBom = new Uint8Array([
		0xfe, 0xff, 0x00, 0x3c, 0x00, 0x70, 0x00, 0x3e,
	]);
	assert.equal(documentEncoding(leBom, 'text/html'), 'utf-16le');
	assert.equal(documentEncoding(beBom, 'text/html'), 'utf-16be');

	// x-user-defined still maps to windows-1252.
	assert.equal(
		documentEncoding(
			encoder.encode('<meta charset="x-user-defined">'),
			'text/html',
		),
		'windows-1252',
	);
});
