import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { noteKeptLoad, keptLoads, registerKeptLoads } from './src/server/keptLoads.ts';
		export { orbByHeaders, orbMedia, orbSniff, ORB_SNIFF_BYTES, peekBody } from './src/server/orb.ts';
		export { KEPT_LOAD } from './src/transport/messages.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-kept-orb.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-router',
				setup(build) {
					build.onResolve({ filter: /^\.\/Router$/ }, () => ({
						path: '__stub_router__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `export const jsonAPI = (fn) => fn;`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('keptLoads: hash stripping, window-only postMessage, FIFO cap, and route handler', async () => {
	const { noteKeptLoad, keptLoads, registerKeptLoads, KEPT_LOAD } =
		await loadModules();

	assert.deepEqual(keptLoads([]), []);
	assert.deepEqual(keptLoads(['https://host/missing']), [[]]);

	const prevClients = globalThis.clients;
	const posted = [];
	globalThis.clients = {
		async get(id) {
			if (id === 'win-1')
				return { type: 'window', postMessage: (m) => posted.push(m) };
			if (id === 'wrk-1')
				return {
					type: 'worker',
					postMessage: () => assert.fail('worker must not receive'),
				};
			return undefined;
		},
	};

	try {
		noteKeptLoad('https://host/app.js#h1', 1, 'win-1');
		noteKeptLoad('https://host/app.js#h2', 2, 'wrk-1');
		await new Promise((r) => setTimeout(r, 10));

		assert.equal(posted.length, 1);
		assert.equal(posted[0][KEPT_LOAD][0], 'https://host/app.js');
		assert.equal(posted[0][KEPT_LOAD][2], 1);

		const list = keptLoads(['https://host/app.js#h3', 'https://host/other.js']);
		assert.equal(list[0].length, 2);
		assert.equal(list[0][0][1], 1);
		assert.equal(list[0][1][1], 2);
		assert.deepEqual(list[1], []);

		const router = { routes: new Map() };
		registerKeptLoads(router);
		const [re, handler] = [...router.routes.entries()][0];
		assert.equal(re.test('/timing/kept'), true);
		assert.deepEqual(handler('not-an-array'), []);
		assert.equal(handler(['https://host/app.js'])[0].length, 2);
	} finally {
		globalThis.clients = prevClients;
	}
});

test('orb: orbByHeaders, orbMedia, orbSniff (incl. BOM/fetchOnly/JSON), and peekBody', async () => {
	const { orbByHeaders, orbMedia, orbSniff, ORB_SNIFF_BYTES, peekBody } =
		await loadModules();
	const enc = new TextEncoder();

	assert.equal(ORB_SNIFF_BYTES, 1024);

	// orbByHeaders
	assert.equal(
		orbByHeaders(
			new Headers({ 'content-type': 'text/javascript; charset=utf-8' }),
			200,
		),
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
		orbByHeaders(new Headers({ 'content-type': 'application/json' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff',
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
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d])), true); // PNG
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true); // JPEG
	assert.equal(orbMedia(new Uint8Array([0x47, 0x49, 0x46, 0x38])), true); // GIF
	assert.equal(
		orbMedia(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])),
		true,
	); // MP4
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), true); // MP3 frame
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x3c, 0x00])), false); // UTF-16LE BOM != MP3

	// orbSniff
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			404,
			enc.encode('ok'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			enc.encode('not-an-image'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!-- c --><html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/xml' }),
			200,
			new Uint8Array([
				0xef,
				0xbb,
				0xbf,
				...enc.encode('<?xml version="1.0"?>'),
			]),
		),
		true,
	);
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
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode(")]}'\n[1,2]"),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('for(;;);{"x":1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('console.log(1)'),
		),
		false,
	);

	// peekBody preserves full stream bytes after reading head
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(enc.encode('hel'));
			controller.enqueue(enc.encode('lo world'));
			controller.close();
		},
	});
	const { head, body } = await peekBody(stream, 5);
	assert.equal(new TextDecoder().decode(head), 'hello');
	assert.equal(await new Response(body).text(), 'hello world');
});
