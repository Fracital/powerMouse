import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('xhrText parses MIME types, resolves overrides, and decodes BOM/XML/charset bytes', async () => {
	const { parseMime, overrideMime, finalMime, isXMLType, decodeText } =
		await load('src/inject/xhrText.ts');

	assert.equal(parseMime(null), null);
	assert.equal(parseMime('not-a-mime'), null);
	assert.deepEqual(parseMime('Text/HTML; charset="UTF-8"'), {
		essence: 'text/html',
		charset: 'UTF-8',
	});
	assert.deepEqual(overrideMime('bad'), {
		essence: 'application/octet-stream',
		charset: null,
	});
	assert.deepEqual(
		finalMime(
			{ essence: 'text/plain', charset: null },
			'application/xml; charset=iso-8859-1',
		),
		{ essence: 'text/plain', charset: 'iso-8859-1' },
	);
	assert.equal(isXMLType('application/xhtml+xml'), true);
	assert.equal(isXMLType('text/html'), false);

	assert.equal(decodeText(new ArrayBuffer(0), null), '');
	const utf16le = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]).buffer;
	assert.equal(decodeText(utf16le, 'utf-8'), 'AB');
	const utf16be = new Uint8Array([0xfe, 0xff, 0x00, 0x43]).buffer;
	assert.equal(decodeText(utf16be, null), 'C');
	const xUser = new Uint8Array([0x80]).buffer;
	assert.equal(decodeText(xUser, 'x-user-defined').charCodeAt(0) & 0xff, 0x80);
	const fallback = new TextEncoder().encode('ok').buffer;
	assert.equal(decodeText(fallback, 'no-such-encoding'), 'ok');
});

test('trusted tracks own injectors, asParsed scoping, and worker bootstrap text', async () => {
	const t = await load('src/inject/trusted.ts');
	assert.equal(t.isOwnInjector('<style>.a{}</style>'), false);
	t.markOwnInjector('<style>.a{}</style>');
	assert.equal(t.isOwnInjector('<style>.a{}</style>'), true);
	assert.equal(t.isOwnInjector('<style>.b{}</style>'), false);

	const el = {};
	assert.equal(t.isParsed(el), false);
	const seen = t.asParsed(el, () => t.isParsed(el));
	assert.equal(seen, true);
	assert.equal(t.isParsed(el), false);

	assert.equal(t.trustedTypesUsed(), false);
	assert.equal(t.trustedWorker('"k"', '{}'), '');
	assert.equal(t.useTrustedTypes('stomp-test-p'), 'stomp-test-p');
	assert.equal(t.trustedTypesUsed(), true);
	assert.ok(t.trustedWorker('"k"', '{}').includes('"stomp-test-p"'));
	assert.equal(t.trustedHTML('<p>hi</p>'), '<p>hi</p>');
});

test('writeTokenizer completeLength holds back split tags, comments, CDATA, and double-escaped scripts', async () => {
	const { completeLength } = await load('src/inject/dom/writeTokenizer.ts');

	assert.equal(completeLength('hello world'), 11);
	assert.equal(completeLength('<div>ok</div><scr'), 13);
	assert.equal(completeLength('<!-->'), 5);
	assert.equal(completeLength('<!---'), 0);
	assert.equal(completeLength('<![CDATA[abc'), 0);
	assert.equal(completeLength('<![CDATA[abc]]>'), 15);
	assert.equal(completeLength('<plaintext>rest'), 0);

	const doubleEscaped = '<script><!--<script>x</script>--></script><sp';
	assert.equal(completeLength(doubleEscaped), doubleEscaped.indexOf('<sp'));

	const unclosedScript = '<b>ok</b><script>const x = 1;';
	assert.equal(
		completeLength(unclosedScript),
		unclosedScript.indexOf('<script>'),
	);
});
