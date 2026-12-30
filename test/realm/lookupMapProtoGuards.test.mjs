import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let webPlatform;
let webAudioRtc;
let canvasGraphics;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-lookup-proto-guards-'));
	const entries = [
		{ src: 'src/realm/mdnWebPlatform.ts', out: 'mdnWebPlatform.mjs' },
		{ src: 'src/realm/mdnWebAudioRtc.ts', out: 'mdnWebAudioRtc.mjs' },
		{ src: 'src/vdom/mdnCanvasGraphics.ts', out: 'mdnCanvasGraphics.mjs' },
	];
	await Promise.all(
		entries.map((entry) =>
			esbuild.build({
				entryPoints: [resolve(entry.src)],
				outfile: join(tempDir, entry.out),
				bundle: true,
				format: 'esm',
				platform: 'neutral',
				mainFields: ['module', 'main'],
				target: 'es2022',
			}),
		),
	);
	webPlatform = await import(
		pathToFileURL(join(tempDir, 'mdnWebPlatform.mjs')).href
	);
	webAudioRtc = await import(
		pathToFileURL(join(tempDir, 'mdnWebAudioRtc.mjs')).href
	);
	canvasGraphics = await import(
		pathToFileURL(join(tempDir, 'mdnCanvasGraphics.mjs')).href
	);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

const PROTO_KEYS = [
	'constructor',
	'toString',
	'valueOf',
	'hasOwnProperty',
	'__proto__',
];

test('VirtualDOMException ignores Object.prototype keys in code lookup', () => {
	for (const key of PROTO_KEYS) {
		const err = new webPlatform.VirtualDOMException('msg', key);
		assert.equal(err.code, 0, key);
	}
	assert.equal(
		new webPlatform.VirtualDOMException('msg', 'NotFoundError').code,
		8,
	);
});

test('VirtualTextDecoder rejects Object.prototype keys as encoding labels', () => {
	for (const key of PROTO_KEYS) {
		assert.throws(
			() => new webPlatform.VirtualTextDecoder(key),
			RangeError,
			key,
		);
	}
	assert.equal(new webPlatform.VirtualTextDecoder('utf-8').encoding, 'utf-8');
});

test('VirtualAudioRtcDOMException ignores Object.prototype keys in code lookup', () => {
	for (const key of PROTO_KEYS) {
		const err = new webAudioRtc.VirtualAudioRtcDOMException('msg', key);
		assert.equal(err.code, 0, key);
	}
	assert.equal(
		new webAudioRtc.VirtualAudioRtcDOMException('msg', 'InvalidStateError')
			.code,
		11,
	);
});

test('parseCssColor rejects Object.prototype keys as named colors', () => {
	for (const key of PROTO_KEYS) {
		assert.equal(canvasGraphics.parseCssColor(key), null, key);
	}
	assert.deepEqual(canvasGraphics.parseCssColor('red'), {
		r: 255,
		g: 0,
		b: 0,
		a: 1,
	});
});
