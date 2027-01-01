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
					sniffCharset,
					documentEncoding,
					xmlEncoding,
					decodeText,
					encodeShell,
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

test('sniffCharset follows BOM, Content-Type, meta, and XML declaration precedence', async () => {
	const { sniffCharset } = await loadCharset();

	assert.equal(sniffCharset(new Uint8Array(0), null), null);
	assert.equal(
		sniffCharset(
			new Uint8Array([0xef, 0xbb, 0xbf, 65]),
			'text/html; charset=latin1',
		),
		'utf-8',
	);
	assert.equal(
		sniffCharset(
			new Uint8Array([0xff, 0xfe, 65, 0]),
			'text/html; charset=utf-8',
		),
		'utf-16le',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xfe, 0xff, 0, 65]), null),
		'utf-16be',
	);
	assert.equal(
		sniffCharset(
			enc.encode('<meta charset="shift_jis">'),
			'text/html; charset="iso-8859-1"',
		),
		'iso-8859-1',
	);
	assert.equal(
		sniffCharset(enc.encode("<meta charset='euc-jp'>"), null),
		'euc-jp',
	);
	assert.equal(
		sniffCharset(enc.encode('<meta charset=koi8-r>'), null),
		'koi8-r',
	);
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta http-equiv="content-type" content="text/html; charset=windows-1251">',
			),
			null,
		),
		'windows-1251',
	);
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta content="text/html; charset=windows-1250" http-equiv="content-type">',
			),
			null,
		),
		'windows-1250',
	);
	assert.equal(
		sniffCharset(
			enc.encode('<?xml version="1.0" encoding="iso-8859-2"?><r/>'),
			null,
		),
		'iso-8859-2',
	);
});

test('documentEncoding, xmlEncoding, and decodeText normalize special labels', async () => {
	const { documentEncoding, xmlEncoding, decodeText } = await loadCharset();

	// Declared UTF-16 without BOM maps to utf-8; with BOM it is preserved.
	assert.equal(
		documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
		'utf-8',
	);
	assert.equal(
		documentEncoding(new Uint8Array([0xff, 0xfe, 65, 0]), null),
		'utf-16le',
	);
	assert.equal(
		documentEncoding(new Uint8Array(0), 'text/html; charset=x-user-defined'),
		'windows-1252',
	);
	assert.equal(
		documentEncoding(
			new Uint8Array(0),
			'text/html; charset=not-a-real-charset',
		),
		'utf-8',
	);

	// xmlEncoding ignores meta tags, preserves BOM, and maps declared UTF-16/x-user-defined.
	assert.equal(
		xmlEncoding(enc.encode('<meta charset="shift_jis"><r/>'), null),
		'utf-8',
	);
	assert.equal(
		xmlEncoding(enc.encode('<?xml encoding="utf-16be"?><r/>'), null),
		'utf-8',
	);
	assert.equal(
		xmlEncoding(enc.encode('<r/>'), 'application/xml; charset=x-user-defined'),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="x-user-defined"?><r/>'),
			null,
		),
		'windows-1252',
	);

	// Unsupported encoding label in decodeText falls back to utf-8.
	assert.equal(decodeText(enc.encode('ok'), 'totally-invalid-encoding'), 'ok');
});

test('encodeShell handles utf-8, utf-16le/be, and escapes non-ASCII for other encodings', async () => {
	const { encodeShell } = await loadCharset();

	assert.deepEqual(Array.from(encodeShell('hi', 'utf-8')), [0x68, 0x69]);
	assert.deepEqual(Array.from(encodeShell('A', 'utf-16le')), [0x41, 0x00]);
	assert.deepEqual(Array.from(encodeShell('A', 'utf-16be')), [0x00, 0x41]);

	const escaped = new TextDecoder('ascii').decode(
		encodeShell('a\u00e9\ud800z', 'windows-1252'),
	);
	assert.equal(escaped, 'a\\u00e9\\ud800z');
});
