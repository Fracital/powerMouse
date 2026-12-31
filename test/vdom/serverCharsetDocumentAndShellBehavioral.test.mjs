import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCharset() {
	const outDir = join(
		tmpdir(),
		`stomp-charset-doc-shell-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'charset.mjs');
	await esbuild.build({
		entryPoints: ['src/server/charset.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server charset: decodeText, sniffCharset, documentEncoding, xmlEncoding, decodeDocument, documentContentType, and encodeShell', async () => {
	const { mod, cleanup } = await loadCharset();
	try {
		const enc = new TextEncoder();
		const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
		const utf16beBom = new Uint8Array([0xfe, 0xff, 0x00, 0x61]);
		const utf16leBom = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);

		// decodeText: default utf-8, explicit windows-1252, invalid label fallback to utf-8
		assert.equal(mod.decodeText(enc.encode('hello')), 'hello');
		assert.equal(
			mod.decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), 'windows-1252'),
			'caf\u00e9',
		);
		assert.equal(
			mod.decodeText(enc.encode('fallback'), 'not-a-real-charset'),
			'fallback',
		);

		// sniffCharset: BOM > Content-Type > meta charset > meta http-equiv (both orders) > xml declaration
		assert.equal(
			mod.sniffCharset(utf8Bom, 'text/html; charset=shift_jis'),
			'utf-8',
		);
		assert.equal(mod.sniffCharset(utf16beBom, null), 'utf-16be');
		assert.equal(mod.sniffCharset(utf16leBom, null), 'utf-16le');
		assert.equal(
			mod.sniffCharset(
				enc.encode('<meta charset="shift_jis">'),
				'text/html; charset="iso-8859-1"',
			),
			'iso-8859-1',
		);
		assert.equal(
			mod.sniffCharset(enc.encode('<meta charset="shift_jis">'), null),
			'shift_jis',
		);
		assert.equal(
			mod.sniffCharset(enc.encode("<meta charset='euc-jp'>"), null),
			'euc-jp',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode(
					'<meta http-equiv="Content-Type" content="text/html; charset=koi8-r">',
				),
				null,
			),
			'koi8-r',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode(
					'<meta content="text/html; charset=big5" http-equiv="content-type">',
				),
				null,
			),
			'big5',
		);
		assert.equal(
			mod.sniffCharset(
				enc.encode('<?xml version="1.0" encoding="iso-8859-2"?>'),
				null,
			),
			'iso-8859-2',
		);
		assert.equal(mod.sniffCharset(new Uint8Array(), null), null);
		assert.equal(mod.sniffCharset(enc.encode('<html></html>'), null), null);

		// documentEncoding: UTF-16 without BOM -> utf-8, x-user-defined -> windows-1252, unknown -> utf-8
		assert.equal(mod.documentEncoding(utf16leBom, null), 'utf-16le');
		assert.equal(
			mod.documentEncoding(enc.encode('<meta charset="utf-16">'), null),
			'utf-8',
		);
		assert.equal(
			mod.documentEncoding(enc.encode(''), 'text/html; charset=utf-16be'),
			'utf-8',
		);
		assert.equal(
			mod.documentEncoding(enc.encode(''), 'text/html; charset=x-user-defined'),
			'windows-1252',
		);
		assert.equal(
			mod.documentEncoding(enc.encode(''), 'text/html; charset=latin1'),
			'windows-1252',
		);
		assert.equal(
			mod.documentEncoding(enc.encode(''), 'text/html; charset=bogus-enc'),
			'utf-8',
		);

		// xmlEncoding: BOM > header > xml decl; ignores meta; UTF-16 without BOM -> utf-8; x-user-defined -> windows-1252
		assert.equal(
			mod.xmlEncoding(utf16beBom, 'application/xml; charset=shift_jis'),
			'utf-16be',
		);
		assert.equal(
			mod.xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="shift_jis"?><root/>'),
				'application/xml; charset=iso-8859-1',
			),
			'windows-1252',
		);
		assert.equal(
			mod.xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="shift_jis"?><root/>'),
				null,
			),
			'shift_jis',
		);
		assert.equal(
			mod.xmlEncoding(enc.encode('<meta charset="shift_jis">'), null),
			'utf-8',
		);
		assert.equal(
			mod.xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="utf-16le"?><root/>'),
				null,
			),
			'utf-8',
		);
		// xmlEncoding checks 'x-user-defined' after TextDecoder label lookup;
		// Node's TextDecoder throws on 'x-user-defined', so it falls back to utf-8.
		let hasUserDefined = false;
		try {
			hasUserDefined =
				new TextDecoder('x-user-defined').encoding === 'x-user-defined';
		} catch {
			hasUserDefined = false;
		}
		assert.equal(
			mod.xmlEncoding(
				enc.encode(''),
				'application/xml; charset=x-user-defined',
			),
			hasUserDefined ? 'windows-1252' : 'utf-8',
		);

		// decodeDocument: auto-detected and explicit encoding override
		assert.equal(
			mod.decodeDocument(
				new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
				'text/html; charset=windows-1252',
			),
			'caf\u00e9',
		);
		assert.equal(
			mod.decodeDocument(
				new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
				null,
				'windows-1252',
			),
			'caf\u00e9',
		);

		// documentContentType
		assert.equal(
			mod.documentContentType(
				'application/xhtml+xml; charset=iso-8859-1',
				'utf-16le',
			),
			'application/xhtml+xml; charset=utf-16le',
		);
		assert.equal(
			mod.documentContentType(' ; charset=utf-8', 'shift_jis'),
			'text/html; charset=shift_jis',
		);
		assert.equal(
			mod.documentContentType(null, 'windows-1252'),
			'text/html; charset=windows-1252',
		);

		// encodeShell: utf-8 raw, utf-16le/utf-16be code units, non-utf-8 escapes >= 0x80 (including lone surrogates)
		assert.deepEqual(
			Array.from(mod.encodeShell('a\u00e9', 'utf-8')),
			Array.from(enc.encode('a\u00e9')),
		);
		assert.deepEqual(
			Array.from(mod.encodeShell('A\u00e9', 'utf-16le')),
			[0x41, 0x00, 0xe9, 0x00],
		);
		assert.deepEqual(
			Array.from(mod.encodeShell('A\u00e9', 'utf-16be')),
			[0x00, 0x41, 0x00, 0xe9],
		);
		assert.equal(
			new TextDecoder('ascii').decode(
				mod.encodeShell('a\u00e9\ud800z', 'shift_jis'),
			),
			'a\\u00e9\\ud800z',
		);
	} finally {
		cleanup();
	}
});
