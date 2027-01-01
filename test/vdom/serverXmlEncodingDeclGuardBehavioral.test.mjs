import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { xmlEncoding } from './src/server/charset.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { xmlEncoding } = mod;
const enc = new TextEncoder();

describe('src/server/charset.ts xmlEncoding fast guard parity', () => {
	test('matches BOM, Content-Type, XML declaration, and non-decl fallback rules', () => {
		// Without <? declaration, returns utf-8 without needing prescan.
		assert.equal(
			xmlEncoding(enc.encode('<root><item/></root>'), null),
			'utf-8',
		);
		assert.equal(xmlEncoding(new Uint8Array(0), null), 'utf-8');
		assert.equal(xmlEncoding(enc.encode('<'), null), 'utf-8');

		// With <? declaration, parses declared encoding.
		assert.equal(
			xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="ISO-8859-1"?><r/>'),
				null,
			),
			'windows-1252',
		);

		// UTF-16 declaration without BOM maps to utf-8.
		assert.equal(
			xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="utf-16le"?><r/>'),
				null,
			),
			'utf-8',
		);

		// Header charset wins over XML declaration.
		assert.equal(
			xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="ISO-8859-1"?><r/>'),
				'application/xml; charset=utf-8',
			),
			'utf-8',
		);

		// BOM wins over Content-Type and XML declaration.
		assert.equal(
			xmlEncoding(
				new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x72, 0x3e]),
				'application/xml; charset=windows-1252',
			),
			'utf-8',
		);
		assert.equal(
			xmlEncoding(
				new Uint8Array([0xff, 0xfe, 0x3c, 0x00]),
				'application/xml; charset=utf-8',
			),
			'utf-16le',
		);
		assert.equal(
			xmlEncoding(
				new Uint8Array([0xfe, 0xff, 0x00, 0x3c]),
				'application/xml; charset=utf-8',
			),
			'utf-16be',
		);
	});
});
