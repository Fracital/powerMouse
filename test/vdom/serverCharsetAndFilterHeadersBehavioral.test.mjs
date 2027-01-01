import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	decodeText,
	sniffCharset,
	documentEncoding,
	xmlEncoding,
	utf8ContentType,
	documentContentType,
	encodeShell,
	scriptEncoding,
	stylesheetEncoding,
} = await loadModule('src/server/charset.ts');

const { locationURL, filterResponseHeaders, browserBytes } = await loadModule(
	'src/server/filterHeaders.ts',
);

const { BYTES_MARKER } = await loadModule('src/transport/messages.ts');
const enc = new TextEncoder();

describe('src/server/charset', () => {
	test('resolves BOM, header, meta (ignoring comments), xml, and fallback encodings', () => {
		const utf16leBom = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
		const utf16beBom = new Uint8Array([0xfe, 0xff, 0x00, 0x61]);
		const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);

		assert.equal(
			sniffCharset(utf16leBom, 'text/html; charset=latin1'),
			'utf-16le',
		);
		assert.equal(sniffCharset(utf16beBom, null), 'utf-16be');
		assert.equal(
			sniffCharset(utf8Bom, 'text/html; charset=shift_jis'),
			'utf-8',
		);

		const commentedMeta = enc.encode(
			'<!--<meta charset="shift_jis">--><meta charset="windows-1252">',
		);
		assert.equal(sniffCharset(commentedMeta, null), 'windows-1252');
		assert.equal(documentEncoding(commentedMeta, null), 'windows-1252');

		const httpEquiv = enc.encode(
			'<meta http-equiv="content-type" content="text/html; charset=iso-8859-2">',
		);
		assert.equal(sniffCharset(httpEquiv, null), 'iso-8859-2');

		assert.equal(
			documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
			'utf-8',
		);
		assert.equal(
			documentEncoding(enc.encode('<meta charset="x-user-defined">'), null),
			'windows-1252',
		);

		const xmlBytes = enc.encode(
			'<?xml version="1.0" encoding="windows-1252"?>',
		);
		assert.equal(xmlEncoding(xmlBytes, null), 'windows-1252');
		assert.equal(
			xmlEncoding(enc.encode('<meta charset="shift_jis">'), null),
			'utf-8',
		);
		assert.equal(
			xmlEncoding(
				enc.encode('<?xml version="1.0" encoding="utf-16be"?>'),
				null,
			),
			'utf-8',
		);
	});

	test('encodes shells, formats content-type, and resolves script/stylesheet encodings', () => {
		assert.equal(
			utf8ContentType('text/html; charset=latin1'),
			'text/html; charset=utf-8',
		);
		assert.equal(
			documentContentType(null, 'shift_jis'),
			'text/html; charset=shift_jis',
		);

		const le = encodeShell('A\u00e9', 'utf-16le');
		assert.deepEqual([...le], [0x41, 0x00, 0xe9, 0x00]);
		const be = encodeShell('A\u00e9', 'utf-16be');
		assert.deepEqual([...be], [0x00, 0x41, 0x00, 0xe9]);
		assert.equal(
			new TextDecoder().decode(encodeShell('hi \u00e9!', 'windows-1252')),
			'hi \\u00e9!',
		);

		assert.equal(decodeText(enc.encode('ok'), 'not-a-real-charset'), 'ok');

		const utf16leBom = new Uint8Array([0xff, 0xfe, 0x61, 0x00]);
		assert.equal(
			scriptEncoding(utf16leBom, null, false, 'shift_jis'),
			'utf-16le',
		);
		assert.equal(scriptEncoding(utf16leBom, null, true, 'shift_jis'), 'utf-8');
		assert.equal(
			scriptEncoding(enc.encode('x'), null, false, 'shift_jis'),
			'shift_jis',
		);

		assert.equal(
			stylesheetEncoding(
				enc.encode('@charset "windows-1252";body{}'),
				null,
				'utf-8',
			),
			'windows-1252',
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
			stylesheetEncoding(enc.encode('body{}'), null, 'shift_jis'),
			'shift_jis',
		);
	});
});

describe('src/server/filterHeaders', () => {
	test('escapes non-ASCII location URLs, strips binding headers, and collapses content-type', () => {
		const base = new URL('https://site.example/dir/page');
		assert.equal(locationURL('/next', base)?.href, 'https://site.example/next');
		assert.equal(
			locationURL('/p/\u00ff', base)?.href,
			'https://site.example/p/%FF',
		);

		const headers = new Headers([
			['content-security-policy', "default-src 'none'"],
			['set-cookie', 'a=1'],
			['strict-transport-security', 'max-age=3600'],
			['cross-origin-resource-policy', 'same-origin'],
			['content-type', 'text/plain; charset=utf-8'],
			['content-type', 'text/plain'],
			['location', '/moved'],
			['x-keep', 'yes'],
		]);
		const fakeUrl = { url: base };
		const redir = filterResponseHeaders(
			headers,
			302,
			fakeUrl,
			(target) => `https://proxy.example/r/${target.url.href}`,
		);
		assert.equal(redir.get('content-security-policy'), null);
		assert.equal(redir.get('set-cookie'), null);
		assert.equal(redir.get('strict-transport-security'), null);
		assert.equal(redir.get('cross-origin-resource-policy'), null);
		assert.equal(redir.get('x-keep'), 'yes');
		assert.equal(redir.get('content-type'), 'text/plain;charset=utf-8');
		assert.equal(
			redir.get('location'),
			'https://proxy.example/r/https://site.example/moved',
		);

		const nonRedir = filterResponseHeaders(
			headers,
			200,
			fakeUrl,
			() => 'https://proxy.example/never',
		);
		assert.equal(nonRedir.get('location'), '/moved');
	});

	test('rewrites non-ASCII content-disposition and marks byte-string headers', () => {
		const headers = new Headers([
			['content-disposition', 'attachment; filename="caf\u00c3\u00a9.txt"'],
			['x-note', 'h\u00e9llo'],
			['server-timing', 'db;desc="caf\u00c3\u00a9"'],
		]);
		browserBytes(
			headers,
			new URL('https://site.example/dl/fallback.bin'),
			true,
		);
		assert.equal(
			headers.get('content-disposition'),
			"attachment; filename*=UTF-8''caf%C3%A9.txt",
		);
		const timing = headers.get('server-timing') ?? '';
		assert.ok(timing.includes(`${BYTES_MARKER};desc="`));
		assert.ok(timing.includes('content-disposition:'));
		assert.ok(timing.includes('x-note:'));

		const navNoName = new Headers([['content-disposition', 'attachment']]);
		browserBytes(
			navNoName,
			new URL('https://site.example/files/report.pdf'),
			true,
		);
		assert.equal(
			navNoName.get('content-disposition'),
			"attachment; filename*=UTF-8''report.pdf",
		);
	});
});
