import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w427-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualBlob slices with negative/clamped offsets and normalizes type', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const b = new mod.VirtualBlob(['abc', new Uint8Array([100, 101, 102])], {
			type: 'Text/Plain',
		});
		assert.equal(b.size, 6);
		assert.equal(b.type, 'text/plain');
		assert.equal(await b.text(), 'abcdef');

		const s1 = b.slice(1, 4, 'Application/Octet-Stream');
		assert.equal(s1.type, 'application/octet-stream');
		assert.equal(await s1.text(), 'bcd');

		const s2 = b.slice(-3);
		assert.equal(await s2.text(), 'def');

		const s3 = b.slice(4, 2);
		assert.equal(s3.size, 0);
		assert.equal(await s3.text(), '');

		const bytes = await b.bytes();
		assert.deepEqual(Array.from(bytes), [97, 98, 99, 100, 101, 102]);
		const buf = await b.arrayBuffer();
		assert.equal(buf.byteLength, 6);

		const file = new mod.VirtualFile(['hello'], 'note.txt', {
			type: 'TEXT/PLAIN',
			lastModified: 1700000000000,
		});
		assert.equal(file.name, 'note.txt');
		assert.equal(file.type, 'text/plain');
		assert.equal(file.lastModified, 1700000000000);
		assert.equal(file.webkitRelativePath, '');
		assert.equal(await file.text(), 'hello');
	} finally {
		await cleanup();
	}
});
