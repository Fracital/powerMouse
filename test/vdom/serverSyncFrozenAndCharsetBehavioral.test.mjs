import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as sf from './src/server/syncFrozen.ts';
				export * as cs from './src/server/charset.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('charset decodes BOM/header/meta/XML/script/stylesheet encodings and encodes shells safely', async () => {
	const { cs } = await loadModules();
	const enc = new TextEncoder();

	// BOM > header > meta > utf-8.
	assert.equal(
		cs.documentEncoding(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
			'text/html; charset=shift_jis',
		),
		'utf-8',
	);
	assert.equal(
		cs.documentEncoding(
			new Uint8Array([0xff, 0xfe, 0x61, 0x00]),
			'text/html; charset=utf-8',
		),
		'utf-16le',
	);
	assert.equal(
		cs.documentEncoding(enc.encode('<meta charset="iso-8859-1">'), 'text/html'),
		'windows-1252',
	);
	assert.equal(
		cs.documentEncoding(
			enc.encode('<!-- <meta charset="shift_jis"> -->'),
			'text/html',
		),
		'utf-8',
	);
	assert.equal(
		cs.documentEncoding(enc.encode('<meta charset="utf-16le">'), 'text/html'),
		'utf-8',
	);
	assert.equal(
		cs.documentEncoding(
			enc.encode('<meta charset="x-user-defined">'),
			'text/html',
		),
		'windows-1252',
	);

	// XML uses XML declaration, ignores HTML meta.
	assert.equal(
		cs.xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="iso-8859-1"?>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		cs.xmlEncoding(enc.encode('<meta charset="iso-8859-1">'), null),
		'utf-8',
	);

	// Stylesheet @charset rule must appear first; UTF-16 @charset maps to utf-8.
	assert.equal(
		cs.stylesheetEncoding(enc.encode('@charset "iso-8859-1"; body{}'), null),
		'windows-1252',
	);
	assert.equal(
		cs.stylesheetEncoding(enc.encode('@charset "utf-16le"; body{}'), null),
		'utf-8',
	);
	assert.equal(
		cs.stylesheetEncoding(enc.encode('body{}'), null, 'iso-8859-2'),
		'iso-8859-2',
	);

	// encodeShell escapes non-ASCII as \uXXXX for legacy encodings and encodes UTF-16.
	const legacy = new TextDecoder().decode(
		cs.encodeShell('var s="caf\u00e9";', 'shift_jis'),
	);
	assert.equal(legacy, 'var s="caf\\u00e9";');
	const u16 = cs.encodeShell('AB', 'utf-16le');
	assert.deepEqual([...u16], [0x41, 0x00, 0x42, 0x00]);
	assert.equal(
		cs.documentContentType('text/html; charset=shift_jis', 'utf-8'),
		'text/html; charset=utf-8',
	);
});

test('syncFrozen learns frozen state once and returns syncSeed when frozen', async () => {
	const { sf } = await loadModules();

	assert.equal(sf.syncFrozen(), undefined);
	assert.equal(
		await sf.syncSeed(
			new URL('https://a.test/'),
			'https://a.test',
			false,
			{ get: async () => [] },
			undefined,
		),
		undefined,
	);

	let kept = null;
	sf.knowSyncFrozen(
		true,
		async () => false,
		(v) => {
			kept = v;
		},
	);
	assert.equal(sf.syncFrozen(), true);
	assert.equal(kept, null);

	const seed = await sf.syncSeed(
		new URL('https://a.test/page'),
		'https://a.test',
		false,
		{ get: async () => [['sid', '1']] },
		{
			localStorage: { getAll: async () => ({ k: 'v' }) },
			sessionStorage: { getAll: async () => ({ s: '2' }) },
		},
	);
	assert.deepEqual(seed, {
		key: 'https://a.test',
		cookies: [['sid', '1']],
		local: { k: 'v' },
		session: { s: '2' },
	});
});
