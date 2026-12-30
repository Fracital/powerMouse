import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWebPlatform() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-wp-enc-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: wpOut,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(wpOut).href);
	return { wp, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualTextEncoder encode and encodeInto handle surrogate pairs and tight buffers', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const enc = new wp.VirtualTextEncoder();
		assert.equal(enc.encoding, 'utf-8');
		const euro = enc.encode('\u20ac');
		assert.deepEqual(Array.from(euro), [0xe2, 0x82, 0xac]);

		// Tight 3-byte destination cannot fit 4-byte emoji (surrogate pair)
		const dest = new Uint8Array(3);
		const res = enc.encodeInto('a\u{1f600}', dest);
		assert.equal(res.read, 1);
		assert.equal(res.written, 1);
		assert.equal(dest[0], 0x61);

		// Lone high surrogate replaced with U+FFFD
		const lone = enc.encode('\ud800');
		assert.deepEqual(Array.from(lone), [0xef, 0xbf, 0xbd]);
	} finally {
		await cleanup();
	}
});

test('VirtualTextDecoder handles windows-1252, utf-16le/be, and fatal invalid UTF-8', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const win1252 = new wp.VirtualTextDecoder('windows-1252');
		assert.equal(win1252.decode(new Uint8Array([0x80, 0x41])), '\u20acA');

		const utf16le = new wp.VirtualTextDecoder('utf-16le');
		assert.equal(
			utf16le.decode(new Uint8Array([0x41, 0x00, 0x42, 0x00])),
			'AB',
		);

		const utf16be = new wp.VirtualTextDecoder('utf-16be');
		assert.equal(
			utf16be.decode(new Uint8Array([0x00, 0x41, 0x00, 0x42])),
			'AB',
		);

		const fatal = new wp.VirtualTextDecoder('utf-8', { fatal: true });
		assert.throws(() => fatal.decode(new Uint8Array([0xff, 0xfe])), TypeError);
		// Must recover cleanly on next decode
		assert.equal(fatal.decode(new Uint8Array([0x6f, 0x6b])), 'ok');
	} finally {
		await cleanup();
	}
});

test('VirtualBlob native line endings and VirtualFile metadata/stream', async () => {
	const { wp, cleanup } = await loadWebPlatform();
	try {
		const b = new wp.VirtualBlob(['a\r\nb\nc'], {
			type: 'TEXT/PLAIN',
			endings: 'transparent',
		});
		assert.equal(b.type, 'text/plain');
		assert.equal(await b.text(), 'a\r\nb\nc');
		assert.equal((await b.arrayBuffer()).byteLength, 6);
		assert.deepEqual(Array.from(await b.bytes()), [97, 13, 10, 98, 10, 99]);

		const reader = b.stream().getReader();
		const { value, done } = await reader.read();
		assert.equal(done, false);
		assert.equal(value.byteLength, 6);
		assert.equal((await reader.read()).done, true);

		const file = new wp.VirtualFile(['hi'], 'greet.txt', {
			type: 'text/plain',
			lastModified: 1234.9,
			webkitRelativePath: 'dir/greet.txt',
		});
		assert.equal(file.name, 'greet.txt');
		assert.equal(file.lastModified, 1234);
		assert.equal(file.webkitRelativePath, 'dir/greet.txt');
	} finally {
		await cleanup();
	}
});
