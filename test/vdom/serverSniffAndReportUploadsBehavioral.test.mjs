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
	SNIFF_BYTES,
	unknownMime,
	sniffDocument,
	saysNosniff,
	nosniffType,
	firstBytes,
} = await loadModule('src/server/sniff.ts');
const { reportingEndpoints } = await loadModule('src/server/reportUploads.ts');

const enc = new TextEncoder();

describe('src/server/sniff', () => {
	test('classifies unknown MIME types, sniffs HTML/XML tags, and enforces nosniff helpers', async () => {
		assert.equal(SNIFF_BYTES, 512);
		assert.equal(unknownMime(''), true);
		assert.equal(unknownMime('unknown/unknown'), true);
		assert.equal(unknownMime('application/unknown'), true);
		assert.equal(unknownMime('*/*'), true);
		assert.equal(unknownMime('invalid'), true);
		assert.equal(unknownMime('text/plain'), false);

		assert.equal(
			sniffDocument(enc.encode('  \t\n<?XML version="1.0"?>')),
			'xml',
		);
		assert.equal(sniffDocument(enc.encode('<!DOCTYPE HTML>')), 'html');
		assert.equal(sniffDocument(enc.encode('<htmlx>')), 'html');
		assert.equal(sniffDocument(enc.encode('  <script>1</script>')), 'html');
		assert.equal(sniffDocument(enc.encode('plain text')), null);
		assert.equal(sniffDocument(enc.encode('\0<html>')), null);

		assert.equal(
			saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
			true,
		);
		assert.equal(
			saysNosniff(new Headers({ 'x-content-type-options': 'NOSNIFF, foo' })),
			true,
		);
		assert.equal(
			saysNosniff(new Headers({ 'x-content-type-options': 'other' })),
			false,
		);

		assert.equal(nosniffType('', null), 'text/plain');
		assert.equal(
			nosniffType('*/*', '*/*; charset=utf-8'),
			'text/plain; charset=utf-8',
		);
		assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);

		const res = new Response('abcdefghij');
		const head = await firstBytes(res, 4);
		assert.equal(new TextDecoder().decode(head), 'abcd');
		assert.equal(await res.text(), 'abcdefghij');
	});
});

describe('src/server/reportUploads reportingEndpoints', () => {
	test('parses structured dictionary endpoints only on https and filters untrusted targets', () => {
		const httpsUrl = new URL('https://app.example/page');
		assert.equal(
			reportingEndpoints(
				'default="https://r.example/csp"',
				new URL('http://app.example/'),
			),
			undefined,
		);
		assert.deepEqual(
			reportingEndpoints(
				'csp="https://r.example/a", local="http://127.0.0.1:8080/r", bad="http://evil.example/r", csp="/b"',
				httpsUrl,
			),
			{
				__proto__: null,
				csp: 'https://app.example/b',
				local: 'http://127.0.0.1:8080/r',
			},
		);
	});
});
