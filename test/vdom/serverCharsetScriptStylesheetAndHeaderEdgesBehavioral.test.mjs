import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCharset() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					scriptEncoding,
					decodeScript,
					stylesheetEncoding,
					decodeDocument,
					utf8ContentType,
					documentContentType,
				} from './src/server/charset.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

const enc = new TextEncoder();

test('scriptEncoding and decodeScript handle module vs classic BOM, headers, and fallback', async () => {
	const { scriptEncoding, decodeScript } = await loadCharset();

	// UTF-8 BOM wins for both classic and module scripts.
	const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
	assert.equal(
		scriptEncoding(utf8Bom, 'text/javascript; charset=shift_jis', false),
		'utf-8',
	);
	assert.equal(
		scriptEncoding(utf8Bom, 'text/javascript; charset=shift_jis', true),
		'utf-8',
	);

	// UTF-16LE BOM is respected for classic scripts, ignored for modules.
	const utf16Bom = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);
	assert.equal(
		scriptEncoding(utf16Bom, null, false, 'windows-1252'),
		'utf-16le',
	);
	assert.equal(scriptEncoding(utf16Bom, null, true, 'windows-1252'), 'utf-8');

	// Classic scripts accept windows-1252 and fall back to environment; modules fall back to utf-8.
	assert.equal(
		scriptEncoding(
			enc.encode('var x=1'),
			'text/javascript; charset=iso-8859-1',
			false,
			'utf-8',
		),
		'windows-1252',
	);
	assert.equal(
		scriptEncoding(
			enc.encode('export {}'),
			'text/javascript; charset=invalid-enc',
			true,
			'windows-1252',
		),
		'utf-8',
	);
	assert.equal(
		scriptEncoding(
			enc.encode('var x=1'),
			'text/javascript; charset=bad-label',
			false,
			'iso-8859-2',
		),
		'iso-8859-2',
	);

	// decodeScript decodes windows-1252 classic byte 0xe9 as 'e' acute.
	assert.equal(
		decodeScript(
			new Uint8Array([0xe9]),
			'text/javascript; charset=windows-1252',
			false,
		),
		'\u00e9',
	);
});

test('stylesheetEncoding enforces exact @charset prefix rule and UTF-16 downgrade', async () => {
	const { stylesheetEncoding } = await loadCharset();

	assert.equal(
		stylesheetEncoding(
			new Uint8Array([0xff, 0xfe, 0x61, 0x00]),
			'text/css; charset=shift_jis',
		),
		'utf-16le',
	);
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "iso-8859-2";'),
			'text/css; charset=windows-1252',
		),
		'windows-1252',
	);
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "windows-1252"; body {}'),
			null,
			'utf-8',
		),
		'windows-1252',
	);
	// Leading space or missing semicolon invalidates @charset rule.
	assert.equal(
		stylesheetEncoding(
			enc.encode(' @charset "windows-1251";'),
			null,
			'iso-8859-2',
		),
		'iso-8859-2',
	);
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "windows-1251" body {}'),
			null,
			'iso-8859-2',
		),
		'iso-8859-2',
	);
	// Declared UTF-16 @charset maps to utf-8.
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "utf-16le"; body {}'),
			null,
			'iso-8859-2',
		),
		'utf-8',
	);
});

test('utf8ContentType, documentContentType, and decodeDocument normalize MIME and encoding', async () => {
	const { utf8ContentType, documentContentType, decodeDocument } =
		await loadCharset();

	assert.equal(utf8ContentType(null), 'text/html; charset=utf-8');
	assert.equal(utf8ContentType(''), 'text/html; charset=utf-8');
	assert.equal(
		utf8ContentType('application/xhtml+xml; charset=shift_jis'),
		'application/xhtml+xml; charset=utf-8',
	);
	assert.equal(
		documentContentType(' ; charset=latin1', 'windows-1252'),
		'text/html; charset=windows-1252',
	);
	assert.equal(
		decodeDocument(new Uint8Array([0xe9]), null, 'windows-1252'),
		'\u00e9',
	);
});
