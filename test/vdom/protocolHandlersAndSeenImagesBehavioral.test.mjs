import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('protocolHandler accepts safelisted and web+ schemes with %s and throws SecurityError/SyntaxError otherwise', async () => {
	const { protocolHandler } = await load('src/inject/dom/protocolHandlers.ts');
	const g = { DOMException };

	assert.equal(
		protocolHandler(g, 'registerProtocolHandler', [
			'mailto',
			'https://a.test/?to=%s',
		]),
		undefined,
	);
	assert.equal(
		protocolHandler(g, 'registerProtocolHandler', [
			'web+custom',
			'https://a.test/?u=%s',
		]),
		undefined,
	);
	assert.throws(
		() =>
			protocolHandler(g, 'registerProtocolHandler', [
				'evil',
				'https://a.test/?u=%s',
			]),
		(e) => e.name === 'SecurityError',
	);
	assert.throws(
		() =>
			protocolHandler(g, 'registerProtocolHandler', [
				'web+123',
				'https://a.test/?u=%s',
			]),
		(e) => e.name === 'SecurityError',
	);
	assert.throws(
		() =>
			protocolHandler(g, 'registerProtocolHandler', [
				'mailto',
				'https://a.test/no-placeholder',
			]),
		(e) => e.name === 'SyntaxError',
	);
});

test('seenImages skips already-loaded documents and reports intersecting images once before disconnecting', async () => {
	const { seenImages } = await load('src/inject/dom/seenImages.ts');
	const posted = [];
	const rafs = [];
	const observed = new Set();
	let observerCb;
	let disconnected = 0;

	const img1 = { complete: false, src: 'https://a.test/1.png' };
	const img2 = { complete: true, src: 'https://a.test/2.png' };
	let imgs = [img1, img2];

	function FakeObserver(cb) {
		observerCb = cb;
	}
	const natives = [
		(cb) => rafs.push(cb),
		FakeObserver,
		function (el) {
			observed.add(el);
		},
		function (el) {
			observed.delete(el);
		},
		() => {
			disconnected++;
		},
		() => imgs,
		function () {
			return this.length;
		},
		function () {
			return this.complete;
		},
		function () {
			return this.src;
		},
		function () {
			return this.target;
		},
		function () {
			return this.isIntersecting;
		},
	];
	const client = {
		global: { document: { readyState: 'complete' } },
		postToWorker: (msg) => posted.push(msg),
	};

	assert.equal(
		seenImages(client, null, () => {}),
		false,
	);
	assert.equal(
		seenImages(client, natives, () => {}),
		true,
	);
	// Run scan frame
	rafs.shift()();
	assert.equal(observed.has(img1), true);
	assert.equal(observed.has(img2), false);

	observerCb([
		{ target: img1, isIntersecting: true },
		{ target: img2, isIntersecting: false },
	]);
	assert.equal(posted.length, 1);
	assert.deepEqual(Object.values(posted[0])[0], ['https://a.test/1.png']);
	assert.equal(observed.has(img1), false);

	// Complete image -> stops and disconnects
	img1.complete = true;
	imgs = [img1, img2];
	while (rafs.length) rafs.shift()();
	assert.equal(disconnected, 1);
});
