import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/charset.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { sniffCharset, documentEncoding, xmlEncoding } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#charset-w774`
);

const enc = new TextEncoder();

test('sniffCharset honors BOM, Content-Type header, meta charset/http-equiv, and XML declaration', () => {
	assert.equal(sniffCharset(new Uint8Array(0), null), null);
	assert.equal(
		sniffCharset(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x3c]),
			'text/html; charset=windows-1252',
		),
		'utf-8',
	);
	assert.equal(
		sniffCharset(
			new Uint8Array([0xff, 0xfe, 0x3c, 0x00]),
			'text/html; charset=windows-1252',
		),
		'utf-16le',
	);
	assert.equal(
		sniffCharset(new Uint8Array([0xfe, 0xff, 0x00, 0x3c]), null),
		'utf-16be',
	);

	assert.equal(
		sniffCharset(
			enc.encode('<meta charset="windows-1252">'),
			'text/html; charset="utf-8"',
		),
		'utf-8',
	);
	assert.equal(
		sniffCharset(enc.encode("<meta charset='windows-1252'>"), null),
		'windows-1252',
	);
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta http-equiv="content-type" content="text/html; charset=windows-1252">',
			),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		sniffCharset(
			enc.encode(
				'<meta content="text/html; charset=windows-1252" http-equiv="content-type">',
			),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		sniffCharset(
			enc.encode('<?xml version="1.0" encoding="windows-1252"?>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		sniffCharset(
			enc.encode(' <?xml version="1.0" encoding="windows-1252"?>'),
			null,
		),
		null,
	);
	assert.equal(
		sniffCharset(
			enc.encode(`${' '.repeat(1024)}<meta charset="windows-1252">`),
			null,
		),
		null,
	);
});

test('documentEncoding and xmlEncoding map UTF-16 declarations to utf-8 and x-user-defined to windows-1252', () => {
	assert.equal(
		documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
		'utf-8',
	);
	assert.equal(
		documentEncoding(enc.encode('<meta charset="x-user-defined">'), null),
		'windows-1252',
	);

	assert.equal(
		xmlEncoding(enc.encode('<meta charset="windows-1252">'), null),
		'utf-8',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="windows-1252"?>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(enc.encode('<?xml version="1.0" encoding="utf-16be"?>'), null),
		'utf-8',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="x-user-defined"?>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="windows-1252"?>'),
			'application/xml; charset=x-user-defined',
		),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			new Uint8Array([0xff, 0xfe, 0x3c, 0x00]),
			'application/xml; charset=windows-1252',
		),
		'utf-16le',
	);
});
