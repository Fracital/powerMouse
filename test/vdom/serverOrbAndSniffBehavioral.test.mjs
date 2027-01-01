import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('orb helpers classify headers and media signatures accurately', async () => {
	const { orbByHeaders, orbMedia } = await loadModule('src/server/orb.ts');

	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'text/css; charset=utf-8' }),
			200,
		),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type':
					'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'application/json',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'NOSNIFF, extra',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/octet-stream' }),
			200,
		),
		'sniff',
	);

	// Media signatures.
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(orbMedia(new Uint8Array([0x00])), false);
	assert.equal(orbMedia(new TextEncoder().encode('<html>')), false);
});

test('sniff helpers detect unknown MIME, HTML/XML documents, nosniff, and firstBytes', async () => {
	const { unknownMime, sniffDocument, saysNosniff, nosniffType, firstBytes } =
		await loadModule('src/server/sniff.ts');
	const enc = (s) => new TextEncoder().encode(s);

	assert.equal(unknownMime(''), true);
	assert.equal(unknownMime('*/*'), true);
	assert.equal(unknownMime('unknown/unknown'), true);
	assert.equal(unknownMime('application/unknown'), true);
	assert.equal(unknownMime('invalid'), true);
	assert.equal(unknownMime('text/plain'), false);

	assert.equal(sniffDocument(enc('  \t\r\n<!DOCTYPE html>')), 'html');
	assert.equal(sniffDocument(enc('<?xml version="1.0"?>')), 'xml');
	assert.equal(sniffDocument(enc('<script>x</script>')), 'html');
	// BOM does not count as ASCII whitespace for sniffDocument.
	assert.equal(
		sniffDocument(new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x70, 0x3e])),
		null,
	);
	assert.equal(sniffDocument(enc('plain text')), null);

	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'nosniff' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': ' nosniff , foo' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'other' })),
		false,
	);

	assert.equal(nosniffType('', '; charset=utf-8'), 'text/plain; charset=utf-8');
	assert.equal(nosniffType('*/*', '*/*'), 'text/plain');
	assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);
	assert.equal(nosniffType('text/html', 'text/html'), null);

	const res = new Response('hello world');
	const head = await firstBytes(res, 5);
	assert.equal(new TextDecoder().decode(head), 'hello');
	// Original response body remains readable.
	assert.equal(await res.text(), 'hello world');
});
