import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { orbByHeaders, orbMedia, orbSniff, ORB_SNIFF_BYTES } from './src/server/orb.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const enc = (s) => new TextEncoder().encode(s);

test('orbByHeaders classifies JS/safelisted, never-sniffed, 206 range, and nosniff headers', async () => {
	const { orbByHeaders, ORB_SNIFF_BYTES } = await loadOrb();

	assert.equal(ORB_SNIFF_BYTES, 1024);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/css' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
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
				'x-content-type-options': 'NoSniff, extra',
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
		orbByHeaders(new Headers({ 'content-type': 'application/json' }), 200),
		'sniff',
	);
});

test('orbSniff and orbMedia detect media, HTML, XML, JSON, empty, and BOM-prefixed bodies', async () => {
	const { orbMedia, orbSniff } = await loadOrb();

	// PNG magic bytes bypass blocking.
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	assert.equal(orbMedia(png), true);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'image/png' }), 200, png),
		false,
	);
	assert.equal(orbMedia(new Uint8Array([0x00])), false);

	// Empty bodies and missing content-type.
	assert.equal(orbSniff(new Headers(), 200, new Uint8Array(0)), false);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			new Uint8Array(0),
		),
		false,
	);

	// HTML, XML, and JSON sniffing.
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc('<!DOCTYPE html><html></html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc('var x = 1;'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/xml' }),
			200,
			enc('<?xml version="1.0"?><root/>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc('{"ok":true}'),
		),
		true,
	);

	// UTF-8 BOM stripped before content sniffing.
	const bomJson = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('{"bom":true}')]);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/plain' }), 200, bomJson),
		true,
	);

	// Non-2xx non-media responses are blocked.
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			404,
			enc('not found'),
		),
		true,
	);
});
