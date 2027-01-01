import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			sniffCharset,
			documentEncoding,
			xmlEncoding,
			decodeDocument,
			documentContentType,
			encodeShell,
			scriptEncoding,
			stylesheetEncoding,
		} from './src/server/charset.ts';
		export { integrityHolds } from './src/server/integrity.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-charset-integrity.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

const enc = new TextEncoder();

test('charset: BOM, Content-Type, meta prescan, comment stripping, XML, encodeShell, script, stylesheet', async () => {
	const {
		sniffCharset,
		documentEncoding,
		xmlEncoding,
		decodeDocument,
		documentContentType,
		encodeShell,
		scriptEncoding,
		stylesheetEncoding,
	} = await loadModules();

	// BOM takes precedence over Content-Type
	assert.equal(
		sniffCharset(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
			'text/html; charset=shift_jis',
		),
		'utf-8',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), null),
		'utf-16le',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xfe, 0xff, 0x00, 0x61]), null),
		'utf-16be',
	);

	// Commented-out meta charset is ignored; real meta charset wins
	const commented = enc.encode(
		'<!-- <meta charset="shift_jis"> --><meta charset="windows-1252">',
	);
	assert.equal(sniffCharset(commented, null), 'windows-1252');
	assert.equal(documentEncoding(commented, null), 'windows-1252');

	// http-equiv="content-type" meta (forward and reversed attribute order)
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta http-equiv="content-type" content="text/html; charset=iso-8859-2">',
			),
			null,
		),
		'iso-8859-2',
	);
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta content="text/html; charset=koi8-r" http-equiv="content-type">',
			),
			null,
		),
		'koi8-r',
	);

	// Declared UTF-16 without BOM maps to utf-8; x-user-defined maps to windows-1252
	assert.equal(
		documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
		'utf-8',
	);
	assert.equal(
		documentEncoding(enc.encode('<meta charset="x-user-defined">'), null),
		'windows-1252',
	);

	// XML encoding ignores <meta charset> and honors <?xml encoding="...">
	assert.equal(
		xmlEncoding(enc.encode('<meta charset="shift_jis"><root/>'), null),
		'utf-8',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="iso-8859-1"?><root/>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="utf-16be"?><root/>'),
			null,
		),
		'utf-8',
	);

	// decodeDocument + documentContentType
	assert.equal(
		decodeDocument(new Uint8Array([0x80]), 'text/html; charset=windows-1252'),
		'\u20ac',
	);
	assert.equal(
		documentContentType('text/html; charset=shift_jis', 'utf-8'),
		'text/html; charset=utf-8',
	);
	assert.equal(
		documentContentType(null, 'windows-1252'),
		'text/html; charset=windows-1252',
	);

	// encodeShell: UTF-16LE/BE and ASCII \uXXXX escaping for non-UTF-8
	const le = encodeShell('A', 'utf-16le');
	assert.deepEqual([...le], [0x41, 0x00]);
	const be = encodeShell('A', 'utf-16be');
	assert.deepEqual([...be], [0x00, 0x41]);
	const escaped = encodeShell('ok\u00e9', 'windows-1252');
	assert.equal(new TextDecoder('ascii').decode(escaped), 'ok\\u00e9');

	// scriptEncoding: module ignores UTF-16 BOM and falls back to utf-8
	assert.equal(
		scriptEncoding(
			new Uint8Array([0xff, 0xfe, 0x61, 0x00]),
			null,
			true,
			'shift_jis',
		),
		'utf-8',
	);
	assert.equal(
		scriptEncoding(
			new Uint8Array([0xff, 0xfe, 0x61, 0x00]),
			null,
			false,
			'shift_jis',
		),
		'utf-16le',
	);
	assert.equal(
		scriptEncoding(enc.encode('let x=1;'), null, false, 'shift_jis'),
		'shift_jis',
	);
	assert.equal(
		scriptEncoding(enc.encode('let x=1;'), null, true, 'shift_jis'),
		'utf-8',
	);

	// stylesheetEncoding: @charset rule and UTF-16 downgrade to utf-8
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "shift_jis";body{}'),
			null,
			'utf-8',
		),
		'utf-8',
	);
	assert.equal(
		stylesheetEncoding(
			enc.encode('@charset "utf-16le";body{}'),
			null,
			'shift_jis',
		),
		'utf-8',
	);
	assert.equal(
		stylesheetEncoding(enc.encode('body{}'), null, 'windows-1252'),
		'windows-1252',
	);
});

test('integrityHolds: strongest algorithm wins, multiple digests, empty/invalid metadata, and mismatch', async () => {
	const { integrityHolds } = await loadModules();
	const bytes = enc.encode('hello world');

	const sha256B64 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes))
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
	const sha512B64 = Buffer.from(await crypto.subtle.digest('SHA-512', bytes))
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

	// Empty or unrecognized mark passes through
	assert.equal(await integrityHolds(bytes, ''), true);
	assert.equal(await integrityHolds(bytes, 'invalid..token'), true);

	// Exact match and multi-digest OR match
	assert.equal(await integrityHolds(bytes, `256-${sha256B64}`), true);
	assert.equal(await integrityHolds(bytes, `256-AAAA.256-${sha256B64}`), true);
	assert.equal(await integrityHolds(bytes, '256-AAAA'), false);

	// Strongest algorithm (sha512) overrides valid weaker algorithm (sha256)
	assert.equal(
		await integrityHolds(bytes, `256-${sha256B64}.512-WRONG`),
		false,
	);
	assert.equal(await integrityHolds(bytes, `256-WRONG.512-${sha512B64}`), true);
});
