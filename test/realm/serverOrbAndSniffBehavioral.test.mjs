import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('orb: orbByHeaders, orbMedia, orbSniff, and peekBody', async () => {
	const { orbByHeaders, orbMedia, orbSniff, peekBody } = await loadBundle(
		`export * from './src/server/orb.ts';`,
	);
	const enc = new TextEncoder();

	// allow JS and safelisted types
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
	// block never-sniffed types and vnd prefixes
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
	// block 206 partial listed types and nosniff on plain/html/xml/json
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff, extra',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	// orbMedia magic bytes and UTF-16 BOM guard
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x61, 0x00])), false);

	// orbSniff blocks HTML/XML/JSON/fetchOnly prefixes and allows media/JS
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('  <!-- c --><!DOCTYPE html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('{"key":"val"}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode(")]}'\n[1,2]"),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('var x = 1;'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
		),
		false,
	);

	// peekBody returns head bytes and replays full stream
	const src = new ReadableStream({
		start(c) {
			c.enqueue(enc.encode('hello '));
			c.enqueue(enc.encode('world'));
			c.close();
		},
	});
	const { head, body } = await peekBody(src, 4);
	assert.equal(new TextDecoder().decode(head), 'hell');
	assert.equal(await new Response(body).text(), 'hello world');
});

test('sniff: unknownMime, sniffDocument, saysNosniff, nosniffType, and firstBytes', async () => {
	const { unknownMime, sniffDocument, saysNosniff, nosniffType, firstBytes } =
		await loadBundle(`export * from './src/server/sniff.ts';`);
	const enc = new TextEncoder();

	assert.equal(unknownMime(''), true);
	assert.equal(unknownMime('*/*'), true);
	assert.equal(unknownMime('unknown/unknown'), true);
	assert.equal(unknownMime('invalid'), true);
	assert.equal(unknownMime('text/plain'), false);

	assert.equal(sniffDocument(enc.encode('  \t<?xml version="1.0"?>')), 'xml');
	assert.equal(sniffDocument(enc.encode('\n<HTMLx>')), 'html');
	assert.equal(sniffDocument(enc.encode('plain text')), null);
	// BOM is not skipped by sniffDocument
	assert.equal(
		sniffDocument(
			new Uint8Array([0xef, 0xbb, 0xbf, 0x3c, 0x68, 0x74, 0x6d, 0x6c]),
		),
		null,
	);

	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'NOSNIFF, foo' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'x-content-type-options': 'other' })),
		false,
	);

	assert.equal(nosniffType('', '; charset=utf-8'), 'text/plain; charset=utf-8');
	assert.equal(nosniffType('*/*', null), 'text/plain');
	assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);

	const res = new Response('abcdef');
	assert.equal(new TextDecoder().decode(await firstBytes(res, 3)), 'abc');
	assert.equal(await res.text(), 'abcdef');
});
