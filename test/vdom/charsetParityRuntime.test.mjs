import assert from 'node:assert/strict';
import test from 'node:test';
import {
	decodeText,
	documentContentType,
	sniffCharset,
	utf8ContentType,
} from '../../src/server/charset.ts';

test('charset decodeText falls back to utf-8 on invalid encoding labels', () => {
	const bytes = new TextEncoder().encode('hello');
	assert.equal(decodeText(bytes, 'not-a-real-charset'), 'hello');
	assert.equal(decodeText(bytes, ''), 'hello');
	assert.equal(decodeText(bytes, 'utf-8'), 'hello');
});

test('charset utf8ContentType and documentContentType normalize charset parameter', () => {
	assert.equal(
		utf8ContentType('text/html; charset=windows-1252'),
		'text/html; charset=utf-8',
	);
	assert.equal(utf8ContentType(null), 'text/html; charset=utf-8');
	assert.equal(
		documentContentType('text/html; charset=iso-8859-1', 'windows-1252'),
		'text/html; charset=windows-1252',
	);
});

test('charset sniffCharset detects UTF-8 BOM and meta charset', () => {
	const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
	assert.equal(sniffCharset(bom), 'utf-8');
	const meta = new TextEncoder().encode('<meta charset="windows-1252">');
	assert.equal(sniffCharset(meta), 'windows-1252');
	assert.equal(sniffCharset(new Uint8Array(0)), null);
});
