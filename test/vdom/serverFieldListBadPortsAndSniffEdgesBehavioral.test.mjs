import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { fieldList } from './src/server/fieldList.ts';
		export { badPort } from './src/server/badPorts.ts';
		export {
			SNIFF_BYTES,
			unknownMime,
			sniffDocument,
			saysNosniff,
			nosniffType,
			firstBytes,
		} from './src/server/sniff.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-field-badport-sniff.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('fieldList and badPort: header ordering and Fetch port blocking', async () => {
	const { fieldList, badPort } = await loadModules();

	const h = new Headers();
	h.append('X-B', '1');
	h.append('X-A', '2');
	h.append('X-B', '3');
	assert.deepEqual(fieldList(h), [
		['x-a', '2'],
		['x-b', '1, 3'],
	]);

	// Default ports (empty url.port) and normal ports are allowed
	assert.equal(badPort(new URL('https://example.com:443/')), false);
	assert.equal(badPort(new URL('http://example.com:80/')), false);
	assert.equal(badPort(new URL('http://example.com:8080/')), false);
	assert.equal(badPort(new URL('http://example.com:3000/')), false);

	// Fetch-blocked ports
	for (const port of [0, 22, 25, 110, 5060, 6000, 6667, 10080]) {
		assert.equal(
			badPort(new URL(`http://example.com:${port}/`)),
			true,
			`port ${port}`,
		);
	}
});

test('sniff: unknownMime, sniffDocument, saysNosniff, nosniffType, and firstBytes', async () => {
	const {
		SNIFF_BYTES,
		unknownMime,
		sniffDocument,
		saysNosniff,
		nosniffType,
		firstBytes,
	} = await loadModules();
	const enc = new TextEncoder();

	assert.equal(SNIFF_BYTES, 512);
	assert.equal(unknownMime(''), true);
	assert.equal(unknownMime('unknown/unknown'), true);
	assert.equal(unknownMime('application/unknown'), true);
	assert.equal(unknownMime('*/*'), true);
	assert.equal(unknownMime('invalid'), true);
	assert.equal(unknownMime('text/plain'), false);
	assert.equal(unknownMime('text/html'), false);

	// Leading ASCII whitespace skipped; BOM/NUL not skipped
	assert.equal(
		sniffDocument(enc.encode(' \t\r\n\f\v<?XML version="1.0"?>')),
		'xml',
	);
	assert.equal(sniffDocument(enc.encode('  <!DoCtYpE HtMl>')), 'html');
	assert.equal(sniffDocument(enc.encode('<htmlx>')), 'html');
	assert.equal(sniffDocument(enc.encode('<script>')), 'html');
	assert.equal(sniffDocument(enc.encode('<!-- c -->')), 'html');
	assert.equal(sniffDocument(new Uint8Array([0x00, 0x3c, 0x70])), null);
	assert.equal(
		sniffDocument(new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x70])),
		null,
	);
	assert.equal(sniffDocument(enc.encode('plain text')), null);
	assert.equal(sniffDocument(enc.encode(' '.repeat(512) + '<html>')), null);

	// saysNosniff
	assert.equal(saysNosniff(new Headers()), false);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': ' NoSnIfF , other' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'other, nosniff' })),
		false,
	);

	// nosniffType
	assert.equal(nosniffType('', null), 'text/plain');
	assert.equal(
		nosniffType('*/*', '*/*; charset=utf-8'),
		'text/plain; charset=utf-8',
	);
	assert.equal(nosniffType('invalid', 'invalid; x=1'), 'text/plain; x=1');
	assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);
	assert.equal(nosniffType('application/unknown', 'application/unknown'), null);
	assert.equal(nosniffType('text/html', 'text/html'), null);

	// firstBytes reads prefix without consuming caller response body
	const res = new Response('abcdefghij');
	const head = await firstBytes(res, 4);
	assert.equal(new TextDecoder().decode(head), 'abcd');
	assert.equal(await res.text(), 'abcdefghij');

	// null body or zero count returns empty bytes
	assert.equal(
		(await firstBytes(new Response(null, { status: 204 }), 10)).length,
		0,
	);
	assert.equal((await firstBytes(new Response('abc'), 0)).length, 0);
});
