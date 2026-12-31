import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/server/orb.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

const enc = new TextEncoder();

test('orbByHeaders handles comma-separated nosniff, 206 partial listed types, and vnd prefixes', async () => {
	const { orbByHeaders } = await loadOrb();

	// Comma-separated x-content-type-options still enables nosniff.
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain; charset=utf-8',
				'x-content-type-options': '  NoSniff , extra',
			}),
			200,
		),
		'block',
	);

	// 206 blocks html/xml/json without nosniff, but text/plain goes to sniff.
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/foo+json' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/plain' }), 206),
		'sniff',
	);

	// Never-sniffed application/vnd.* prefixes.
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/vnd.ms-excel' }),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type':
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			}),
			200,
		),
		'block',
	);
	// Unlisted vnd type still sniffs.
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'application/vnd.custom-thing' }),
			200,
		),
		'sniff',
	);
});

test('orbMedia distinguishes MPEG sync bytes from UTF-16 BOM and short buffers', async () => {
	const { orbMedia } = await loadOrb();

	assert.equal(orbMedia(new Uint8Array([0xff])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x7b, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xff, 0x00, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), true);
});

test('orbSniff handles BOM, >16KiB chunked decode, HTML comments, escaped JSON keys, and whitespace XSSI', async () => {
	const { orbSniff } = await loadOrb();

	// UTF-8 BOM before <!doctype html>
	const bomHtml = new Uint8Array([
		0xef,
		0xbb,
		0xbf,
		...enc.encode('<!DOCTYPE html>'),
	]);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/html' }), 200, bomHtml),
		true,
	);

	// Multiple comments before HTML tag vs unclosed comment vs non-tag prefix.
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!-- a --><!-- b -->  <div/>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!-- unclosed <script>'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<divine>'),
		),
		false,
	);

	// Escaped quote and line continuation inside JSON key.
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"a\\"b": 1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"a\\\\": 1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"a\\\nb": 1}'),
		),
		false,
	);

	// >16KiB chunked decode path in orbSniff.
	const big = new Uint8Array(0x4200);
	big.fill(0x20);
	big.set(enc.encode('{"big":1}'), 0x4100);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/plain' }), 200, big),
		true,
	);

	// Case-insensitive whitespace-tolerant XSSI prefixes for non-listed MIME types.
	const other = new Headers({ 'content-type': 'application/octet-stream' });
	assert.equal(orbSniff(other, 200, enc.encode('FOR ( ; ; ) ; {}')), true);
	assert.equal(orbSniff(other, 200, enc.encode('WHILE ( 1 ) ; {}')), true);
	assert.equal(orbSniff(other, 200, enc.encode(") ] } ' []")), true);

	// Non-media image/* bytes blocked; empty content-type allowed; non-2xx blocked.
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			enc.encode('not-a-png'),
		),
		true,
	);
	assert.equal(orbSniff(new Headers(), 200, enc.encode('{"a":1}')), false);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			404,
			enc.encode('missing'),
		),
		true,
	);
});

test('peekBody skips empty chunks, cancels upstream on returned-stream cancel, and propagates peek errors', async () => {
	const { peekBody } = await loadOrb();

	// Empty chunks interleaved with real data.
	const src = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(enc.encode('ab'));
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(enc.encode('cdef'));
			controller.close();
		},
	});
	const { head, body } = await peekBody(src, 4);
	assert.equal(new TextDecoder().decode(head), 'abcd');
	assert.equal(await new Response(body).text(), 'abcdef');

	// Cancelling the returned body cancels the underlying stream.
	let cancelled = false;
	const endless = new ReadableStream({
		start(controller) {
			controller.enqueue(enc.encode('hello'));
		},
		cancel() {
			cancelled = true;
		},
	});
	const peeked = await peekBody(endless, 2);
	assert.equal(new TextDecoder().decode(peeked.head), 'he');
	await peeked.body.cancel('stop');
	assert.equal(cancelled, true);

	// Error during peek rejects cleanly.
	const broken = new ReadableStream({
		pull() {
			throw new Error('boom');
		},
	});
	await assert.rejects(() => peekBody(broken, 8), /boom/);
});
