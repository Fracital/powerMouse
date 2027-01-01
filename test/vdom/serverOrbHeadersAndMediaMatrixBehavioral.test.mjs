import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/orb.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { orbByHeaders, orbMedia } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#orb-matrix-w785`
);

test('orbByHeaders classifies JS, never-sniffed, 206, nosniff, and sniff MIME types', () => {
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/event-stream' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/csv' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/json' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/html',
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
		orbByHeaders(new Headers({ 'content-type': 'image/png' }), 200),
		'sniff',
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

test('orbMedia recognizes image/audio/video magic bytes and rejects short or BOM inputs', () => {
	assert.equal(orbMedia(new Uint8Array(0)), false);
	assert.equal(orbMedia(new Uint8Array([0x89])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x00, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0x3c, 0x68, 0x74, 0x6d])), false);

	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(orbMedia(new Uint8Array([0x47, 0x49, 0x46, 0x38])), true);
	assert.equal(orbMedia(new Uint8Array([0x42, 0x4d, 0x00, 0x00])), true);
	assert.equal(orbMedia(new Uint8Array([0x52, 0x49, 0x46, 0x46])), true);
	assert.equal(
		orbMedia(new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])),
		true,
	);
});
