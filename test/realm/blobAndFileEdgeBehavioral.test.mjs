import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w363-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualBlob slice bounds, MIME normalization, stream, and arrayBuffer copy', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const b = new wp.VirtualBlob(['abcdef'], { type: 'Text/Plain' });
		assert.equal(b.size, 6);
		assert.equal(b.type, 'text/plain');

		assert.equal(await b.slice(-3).text(), 'def');
		assert.equal(await b.slice(1, -1).text(), 'bcde');
		assert.equal(await b.slice(4, 2).text(), '');
		assert.equal(b.slice(0, 2, 'Application/JSON').type, 'application/json');

		const ab = await b.arrayBuffer();
		new Uint8Array(ab)[0] = 0x5a;
		assert.equal(await b.text(), 'abcdef');

		const reader = b.stream().getReader();
		const { value, done } = await reader.read();
		assert.equal(done, false);
		assert.equal(new TextDecoder().decode(value), 'abcdef');
		assert.equal((await reader.read()).done, true);
	} finally {
		await cleanup();
	}
});

test('VirtualFile metadata, inheritance, and reading', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const f = new wp.VirtualFile(['hello'], 'note.txt', {
			type: 'TEXT/PLAIN',
			lastModified: 1700000000000,
		});
		assert.equal(f instanceof wp.VirtualBlob, true);
		assert.equal(f.name, 'note.txt');
		assert.equal(f.type, 'text/plain');
		assert.equal(f.lastModified, 1700000000000);
		assert.equal(f.size, 5);
		assert.equal(await f.text(), 'hello');
	} finally {
		await cleanup();
	}
});
