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
const { sniffCharset, xmlEncoding } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#charset-prescan-w797`
);

const enc = new TextEncoder();

test('prescanHead handles high bytes, late meta tags within 1024 bytes, and XML declarations', () => {
	const pad = new Uint8Array(900).fill(0x85);
	const meta = enc.encode('<meta charset="windows-1252">');
	const buf = new Uint8Array(pad.length + meta.length);
	buf.set(pad);
	buf.set(meta, pad.length);
	assert.equal(sniffCharset(buf, null), 'windows-1252');

	const tooLate = new Uint8Array(1024 + meta.length);
	tooLate.fill(0x20, 0, 1024);
	tooLate.set(meta, 1024);
	assert.equal(sniffCharset(tooLate, null), null);

	const xmlBuf = enc.encode('<?xml version="1.0" encoding="windows-1252"?>');
	assert.equal(xmlEncoding(xmlBuf, null), 'windows-1252');
});
