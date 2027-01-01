import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const result = await esbuild.build({
		entryPoints: ['src/server/orb.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('orbByHeaders enforces JS/safelist allow, never-sniffed block, 206 block, and nosniff', async () => {
	const { orbByHeaders } = await loadOrb();

	// JS and safelisted types are always allowed
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'text/javascript; charset=utf-8' }),
			200,
		),
		'allow',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/javascript' }),
			200,
		),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/css' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'image/svg+xml' }), 200),
		'allow',
	);

	// Never-sniffed types and prefixes are always blocked
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/vnd.ms-excel' }),
			200,
		),
		'block',
	);

	// 206 Partial Content blocks HTML/XML/JSON even without nosniff
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/ld+json' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/plain' }), 206),
		'sniff',
	);

	// nosniff blocks listed types and text/plain, including comma-separated XCTO
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': '  NOSNIFF , extra',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'application/octet-stream',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'sniff',
	);
});

test('orbMedia recognizes PNG/GIF/BMP/MP4 and rejects UTF-16 BOM as MPEG sync', async () => {
	const { orbMedia } = await loadOrb();

	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])), true);
	assert.equal(orbMedia(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39])), true);
	assert.equal(orbMedia(new Uint8Array([0x42, 0x4d])), true);
	assert.equal(
		orbMedia(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])),
		true,
	);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x3c, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0x42])), false);
});
