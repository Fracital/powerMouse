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
		`stomp-charset-script-style-test-${process.pid}-${Date.now()}`,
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

test('server charset: scriptEncoding, decodeScript, stylesheetEncoding, and utf8ContentType', async () => {
	const { mod, cleanup } = await loadCharset();
	try {
		const enc = new TextEncoder();
		const utf16leBom = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
		const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);

		// Classic script honors UTF-16 BOM, Content-Type charset, and environment fallback
		assert.equal(mod.scriptEncoding(utf16leBom, null, false), 'utf-16le');
		assert.equal(mod.scriptEncoding(utf8Bom, null, false), 'utf-8');
		assert.equal(
			mod.scriptEncoding(
				enc.encode('var x=1;'),
				'text/javascript; charset=iso-8859-1',
				false,
			),
			'windows-1252',
		);
		assert.equal(
			mod.scriptEncoding(enc.encode('var x=1;'), null, false, 'shift_jis'),
			'shift_jis',
		);

		// Module script ignores UTF-16 BOM and falls back to utf-8 (not environment)
		assert.equal(
			mod.scriptEncoding(utf16leBom, null, true, 'shift_jis'),
			'utf-8',
		);
		assert.equal(mod.scriptEncoding(utf8Bom, null, true, 'shift_jis'), 'utf-8');
		assert.equal(
			mod.scriptEncoding(enc.encode('export {};'), null, true, 'shift_jis'),
			'utf-8',
		);

		// decodeScript decodes windows-1252 byte 0xe9 to 'é'
		assert.equal(
			mod.decodeScript(
				new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
				'text/javascript; charset=windows-1252',
				false,
			),
			'café',
		);

		// stylesheetEncoding: BOM, header, @charset rule (UTF-16 coerced to UTF-8), environment fallback
		assert.equal(mod.stylesheetEncoding(utf16leBom, null), 'utf-16le');
		assert.equal(
			mod.stylesheetEncoding(
				enc.encode('@charset "shift_jis"; body{}'),
				'text/css; charset=iso-8859-1',
			),
			'windows-1252',
		);
		assert.equal(
			mod.stylesheetEncoding(enc.encode('@charset "shift_jis"; body{}'), null),
			'shift_jis',
		);
		assert.equal(
			mod.stylesheetEncoding(enc.encode('@charset "utf-16"; body{}'), null),
			'utf-8',
		);
		assert.equal(
			mod.stylesheetEncoding(enc.encode('body{}'), null, 'windows-1252'),
			'windows-1252',
		);

		// utf8ContentType rewrites charset parameter to utf-8
		assert.equal(
			mod.utf8ContentType('text/html; charset=shift_jis'),
			'text/html; charset=utf-8',
		);
		assert.equal(mod.utf8ContentType(null), 'text/html; charset=utf-8');
	} finally {
		cleanup();
	}
});
