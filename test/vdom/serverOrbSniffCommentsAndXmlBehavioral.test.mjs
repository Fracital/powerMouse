import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const entry = path.resolve('src/server/orb.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('orbSniff strips BOMs and classifies HTML, XML, JSON, text/plain, and default bodies', async () => {
	const { orbSniff } = await loadOrb();
	const enc = new TextEncoder();

	// UTF-8 BOM + HTML comment + script tag
	const htmlWithBom = new Uint8Array([
		0xef,
		0xbb,
		0xbf,
		...enc.encode('<!-- lead --><script>1</script>'),
	]);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/html' }), 200, htmlWithBom),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('console.log(1);'),
		),
		false,
	);

	// UTF-16BE / UTF-16LE BOM before XML declaration
	const xmlBe = new Uint8Array([
		0xfe,
		0xff,
		...enc.encode('<?xml version="1.0"?>'),
	]);
	const xmlLe = new Uint8Array([
		0xff,
		0xfe,
		...enc.encode('<?xml version="1.0"?>'),
	]);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/xml' }), 200, xmlBe),
		true,
	);
	assert.equal(
		orbSniff(new Headers({ 'content-type': 'text/xml' }), 200, xmlLe),
		true,
	);

	// text/plain sniffs HTML, XML, and JSON
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('{"ok":true}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('plain prose only'),
		),
		false,
	);

	// JSON object for application/json and XSSI prefix for default type
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"a":1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/octet-stream' }),
			200,
			enc.encode(')]}\'\n{"a":1}'),
		),
		true,
	);
});

test('peekBody replays full body across chunks, propagates read errors, and forwards cancel', async () => {
	const { peekBody } = await loadOrb();
	const enc = new TextEncoder();

	// Multi-chunk body with head truncation
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(enc.encode('hello '));
			controller.enqueue(enc.encode('world!'));
			controller.close();
		},
	});
	const { head, body } = await peekBody(stream, 4);
	assert.equal(new TextDecoder().decode(head), 'hell');
	assert.equal(await new Response(body).text(), 'hello world!');

	// Initial read error rejects and cancels source
	let cancelled = false;
	const failing = new ReadableStream({
		pull() {
			throw new Error('boom');
		},
		cancel() {
			cancelled = true;
		},
	});
	await assert.rejects(() => peekBody(failing, 16), /boom/);
	assert.equal(cancelled, false); // pull threw directly inside stream controller

	// Explicit cancel on returned body propagates to active source reader
	let sourceCancelled = false;
	const open = new ReadableStream({
		start(controller) {
			controller.enqueue(enc.encode('ab'));
		},
		cancel() {
			sourceCancelled = true;
		},
	});
	const peeked = await peekBody(open, 2);
	assert.equal(new TextDecoder().decode(peeked.head), 'ab');
	await peeked.body.cancel('stop');
	assert.equal(sourceCancelled, true);
});
