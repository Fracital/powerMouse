import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const entry = path.resolve('src/realm/mdnWebPlatform.ts');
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

test('VirtualBlob slice covers empty, nested, negative, past-end, and isolation cases', async () => {
	const { VirtualBlob } = await loadWebPlatform();

	const empty = new VirtualBlob();
	assert.equal(empty.size, 0);
	assert.equal(empty.type, '');
	assert.equal(await empty.slice().text(), '');
	assert.equal(await empty.slice(-5, 5).text(), '');

	const blob = new VirtualBlob(['0123456789'], { type: 'Text/Plain' });
	assert.equal(blob.size, 10);
	assert.equal(blob.type, 'text/plain');

	// Full copy and nested slices
	const full = blob.slice();
	assert.equal(await full.text(), '0123456789');
	assert.equal(full.type, '');

	const mid = blob.slice(2, 8, 'TEXT/HTML');
	assert.equal(mid.size, 6);
	assert.equal(mid.type, 'text/html');
	assert.equal(await mid.text(), '234567');

	const nested = mid.slice(1, -1, 'application/octet-stream');
	assert.equal(nested.size, 4);
	assert.equal(nested.type, 'application/octet-stream');
	assert.equal(await nested.text(), '3456');

	const nestedAgain = nested.slice(-2);
	assert.equal(await nestedAgain.text(), '56');

	// Negative, clamped, reversed, and past-end ranges
	assert.equal(await blob.slice(-3).text(), '789');
	assert.equal(await blob.slice(-100, 3).text(), '012');
	assert.equal(await blob.slice(-4, -1).text(), '678');
	assert.equal(await blob.slice(8, 2).text(), '');
	assert.equal(await blob.slice(10, 20).text(), '');
	assert.equal(await blob.slice(5, 999).text(), '56789');
	assert.equal(await blob.slice(Number.NaN, 3).text(), '012');
	assert.equal(await blob.slice(7, Number.POSITIVE_INFINITY).text(), '789');

	// Mutating arrayBuffer()/bytes() copies does not mutate original blob
	const buf = await blob.arrayBuffer();
	new Uint8Array(buf)[0] = 0x58;
	const copy = await blob.bytes();
	copy[1] = 0x59;
	assert.equal(await blob.text(), '0123456789');
});

test('VirtualFile preserves metadata, lastModified normalization, and slice behavior', async () => {
	const { VirtualBlob, VirtualFile } = await loadWebPlatform();

	const before = Date.now();
	const def = new VirtualFile(['hello'], 'greeting.txt', {
		type: 'Text/Plain',
	});
	const after = Date.now();
	assert.equal(def.name, 'greeting.txt');
	assert.equal(def.size, 5);
	assert.equal(def.type, 'text/plain');
	assert.equal(def.webkitRelativePath, '');
	assert.ok(def.lastModified >= before && def.lastModified <= after);

	const explicit = new VirtualFile(['abcdef'], 'data.bin', {
		type: 'application/octet-stream',
		lastModified: 1700000000123.9,
		webkitRelativePath: 'dir/data.bin',
	});
	assert.equal(explicit.lastModified, 1700000000123);
	assert.equal(explicit.webkitRelativePath, 'dir/data.bin');

	const nanMod = new VirtualFile(['x'], 'nan.txt', {
		lastModified: Number.NaN,
	});
	assert.equal(nanMod.lastModified, 0);

	const infMod = new VirtualFile(['x'], 'inf.txt', {
		lastModified: Number.POSITIVE_INFINITY,
	});
	assert.equal(infMod.lastModified, 0);

	const sliced = explicit.slice(1, 4, 'text/plain');
	assert.ok(sliced instanceof VirtualBlob);
	assert.equal(sliced instanceof VirtualFile, false);
	assert.equal(sliced.type, 'text/plain');
	assert.equal(await sliced.text(), 'bcd');
});
