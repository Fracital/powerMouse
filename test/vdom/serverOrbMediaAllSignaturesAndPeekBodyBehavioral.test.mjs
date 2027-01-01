import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { orbByHeaders, orbMedia, peekBody } from './src/server/orb.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('orbByHeaders covers JS/safelist allow, never-sniffed block, 206, and nosniff rules', async () => {
	const { orbByHeaders } = await loadOrb();
	const hdr = (ct, xcto) => {
		const h = new Headers({ 'content-type': ct });
		if (xcto) h.set('x-content-type-options', xcto);
		return h;
	};

	for (const allow of [
		'text/jscript',
		'text/javascript; charset=utf-8',
		'text/x-javascript',
		'text/javascript1.5',
		'application/javascript',
		'application/x-ecmascript',
		'text/css',
		'image/svg+xml',
		'text/vtt',
	]) {
		assert.equal(orbByHeaders(hdr(allow), 200), 'allow', allow);
	}

	for (const block of [
		'text/csv',
		'application/pdf',
		'application/gzip',
		'text/event-stream',
		'application/msword',
		'application/msexcel',
		'multipart/byteranges',
		'application/x-protobuf',
		'application/mspowerpoint',
		'application/msword-template',
		'application/vnd.apple.pkpass',
		'application/vnd.ms-excel',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	]) {
		assert.equal(orbByHeaders(hdr(block), 200), 'block', block);
	}

	assert.equal(orbByHeaders(hdr('text/html'), 206), 'block');
	assert.equal(orbByHeaders(hdr('application/vnd.api+json'), 206), 'block');
	assert.equal(orbByHeaders(hdr('application/atom+xml'), 206), 'block');
	assert.equal(orbByHeaders(hdr('text/plain'), 206), 'sniff');
	assert.equal(
		orbByHeaders(hdr('text/plain', ' NoSniff , extra'), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(hdr('application/octet-stream', 'nosniff'), 200),
		'sniff',
	);
});

test('orbMedia detects binary signatures and rejects short buffers and UTF-16 BOMs', async () => {
	const { orbMedia } = await loadOrb();

	assert.equal(orbMedia(new Uint8Array(0)), false);
	assert.equal(orbMedia(new Uint8Array([0xff])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x00, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xff, 0x00, 0x00])), false);

	const signatures = [
		[0x89, 0x50, 0x4e, 0x47], // PNG
		[0xff, 0xd8, 0xff, 0xe0], // JPEG
		[0x47, 0x49, 0x46, 0x38], // GIF
		[0x42, 0x4d], // BMP
		[0x00, 0x00, 0x01, 0x00], // ICO
		[0x00, 0x00, 0x02, 0x00], // CUR
		[0x52, 0x49, 0x46, 0x46], // RIFF
		[0x4f, 0x67, 0x67, 0x53], // Ogg
		[0x1a, 0x45, 0xdf, 0xa3], // WebM
		[0x49, 0x44, 0x33], // ID3
		[0x66, 0x4c, 0x61, 0x43], // FLAC
		[0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], // MP4 ftyp
		[0xff, 0xfb, 0x90, 0x00], // MPEG audio sync
	];
	for (const sig of signatures) {
		assert.equal(orbMedia(new Uint8Array(sig)), true, sig.join(','));
	}
});

test('peekBody skips empty chunks, preserves full body bytes, and propagates cancel', async () => {
	const { peekBody } = await loadOrb();

	const emptyPeek = await peekBody(
		new ReadableStream({ start: (c) => c.close() }),
		8,
	);
	assert.equal(emptyPeek.head.length, 0);
	assert.equal(await new Response(emptyPeek.body).text(), '');

	let cancelled = false;
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(new Uint8Array([1, 2]));
			controller.enqueue(new Uint8Array([3, 4, 5, 6]));
		},
		cancel() {
			cancelled = true;
		},
	});
	const { head, body } = await peekBody(stream, 4);
	assert.deepEqual(Array.from(head), [1, 2, 3, 4]);
	const reader = body.getReader();
	assert.deepEqual(Array.from((await reader.read()).value), [1, 2]);
	await reader.cancel('done');
	assert.equal(cancelled, true);
});
