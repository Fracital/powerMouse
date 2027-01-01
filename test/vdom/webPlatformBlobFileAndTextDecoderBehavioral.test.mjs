import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualBlob,
					VirtualFile,
					VirtualTextDecoder,
				} from './src/realm/mdnWebPlatform.ts';
			`,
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

test('VirtualBlob and VirtualFile cover mixed parts, slice edges, bytes(), stream(), and metadata', async () => {
	const { VirtualBlob, VirtualFile } = await loadWebPlatform();

	const prefix = new VirtualBlob(['hel']);
	const blob = new VirtualBlob(
		[prefix, new Uint8Array([0x6c, 0x6f]), ' world'],
		{
			type: 'TEXT/PLAIN',
		},
	);
	assert.equal(blob.size, 11);
	assert.equal(blob.type, 'text/plain');
	assert.equal(await blob.text(), 'hello world');

	// slice() edge cases.
	assert.equal(await blob.slice().text(), 'hello world');
	assert.equal(await blob.slice(4, 2).text(), '');
	assert.equal(await blob.slice(6, 999).text(), 'world');
	assert.equal(await blob.slice(-5).text(), 'world');
	assert.equal(
		blob.slice(0, 5, 'Application/Octet-Stream').type,
		'application/octet-stream',
	);

	// bytes() matches exact UTF-8 payload.
	assert.deepEqual(await blob.bytes(), new TextEncoder().encode('hello world'));

	// stream() yields exact bytes.
	const reader = blob.stream().getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const combined = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
	let off = 0;
	for (const c of chunks) {
		combined.set(c, off);
		off += c.byteLength;
	}
	assert.equal(new TextDecoder().decode(combined), 'hello world');

	// VirtualFile metadata.
	const f = new VirtualFile(['abc'], 'note.txt', {
		type: 'text/plain',
		lastModified: 1700000000000,
	});
	assert.equal(f.name, 'note.txt');
	assert.equal(f.type, 'text/plain');
	assert.equal(f.lastModified, 1700000000000);
	assert.equal(await f.text(), 'abc');
});

test('VirtualTextDecoder handles multi-encoding decoding, BOM stripping, and invalid label RangeError', async () => {
	const { VirtualTextDecoder } = await loadWebPlatform();

	assert.equal(
		new VirtualTextDecoder('utf-8').decode(new Uint8Array([0x68, 0x69])),
		'hi',
	);
	// 0x80 in windows-1252 is Euro sign U+20AC.
	assert.equal(
		new VirtualTextDecoder('windows-1252').decode(new Uint8Array([0x80])),
		'\u20ac',
	);
	assert.equal(
		new VirtualTextDecoder('iso-8859-1').decode(new Uint8Array([0xe9])),
		'\u00e9',
	);
	assert.equal(
		new VirtualTextDecoder('latin1').decode(new Uint8Array([0xe9])),
		'\u00e9',
	);

	// UTF-16LE with BOM stripped.
	assert.equal(
		new VirtualTextDecoder('utf-16le').decode(
			new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]),
		),
		'AB',
	);
	// UTF-16BE with BOM stripped.
	assert.equal(
		new VirtualTextDecoder('utf-16be').decode(
			new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x00, 0x42]),
		),
		'AB',
	);

	assert.throws(() => new VirtualTextDecoder(''), RangeError);
	assert.throws(() => new VirtualTextDecoder('not-an-encoding'), RangeError);
});
