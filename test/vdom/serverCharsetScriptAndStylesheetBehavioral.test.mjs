import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCharset() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					scriptEncoding,
					decodeScript,
					stylesheetEncoding,
					utf8ContentType,
					documentContentType,
					decodeText,
				} from './src/server/charset.ts';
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

test('scriptEncoding and decodeScript handle module vs classic scripts, BOMs, and environment fallback', async () => {
	const { scriptEncoding, decodeScript } = await loadCharset();

	const utf16Bom = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
	assert.equal(scriptEncoding(utf16Bom, null, false, 'shift_jis'), 'utf-16le');
	// Module scripts ignore UTF-16 BOM and fall back to UTF-8.
	assert.equal(scriptEncoding(utf16Bom, null, true, 'shift_jis'), 'utf-8');

	const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
	assert.equal(
		scriptEncoding(utf8Bom, 'text/javascript; charset=iso-8859-1', true),
		'utf-8',
	);

	// Classic scripts inherit document environment encoding when no BOM or header is set.
	assert.equal(
		scriptEncoding(enc('var x=1;'), null, false, 'shift_jis'),
		'shift_jis',
	);
	assert.equal(
		scriptEncoding(enc('export const x=1;'), null, true, 'shift_jis'),
		'utf-8',
	);

	assert.equal(
		decodeScript(new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]), null, false),
		'ok',
	);
});

test('stylesheetEncoding handles @charset rules, UTF-16 fallback, BOM, and Content-Type', async () => {
	const {
		stylesheetEncoding,
		utf8ContentType,
		documentContentType,
		decodeText,
	} = await loadCharset();

	assert.equal(
		stylesheetEncoding(
			enc('@charset "windows-1252"; body{}'),
			null,
			'iso-8859-2',
		),
		'windows-1252',
	);
	assert.equal(
		stylesheetEncoding(enc('@charset "utf-16le"; body{}'), null, 'iso-8859-2'),
		'utf-8',
	);
	// Leading space disqualifies @charset rule per CSS Syntax.
	assert.equal(
		stylesheetEncoding(
			enc(' @charset "windows-1252"; body{}'),
			null,
			'iso-8859-2',
		),
		'iso-8859-2',
	);
	assert.equal(
		stylesheetEncoding(
			enc('@charset "iso-8859-2"; body{}'),
			'text/css; charset=iso-8859-1',
			'utf-8',
		),
		'windows-1252',
	);
	assert.equal(
		stylesheetEncoding(
			new Uint8Array([0xfe, 0xff, 0x00, 0x61]),
			'text/css; charset=iso-8859-2',
		),
		'utf-16be',
	);

	assert.equal(
		utf8ContentType('text/html; charset=iso-8859-2'),
		'text/html; charset=utf-8',
	);
	assert.equal(utf8ContentType(null), 'text/html; charset=utf-8');
	assert.equal(
		documentContentType('text/html; charset=iso-8859-1', 'windows-1252'),
		'text/html; charset=windows-1252',
	);
	assert.equal(decodeText(enc('hello'), 'utf-8'), 'hello');
});
