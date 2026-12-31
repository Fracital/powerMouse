import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w490-beh-'));
	const out = path.join(dir, 'wp.mjs');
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

test('VirtualBlob handles endings, mixed parts, copy isolation, stream, and slice', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualBlob(['x'], { endings: 'bogus' }),
			TypeError,
		);

		const norm = new mod.VirtualBlob(['a\r\nb\rc'], {
			endings: 'native',
			type: 'Text/Plain',
		});
		assert.equal(norm.type, 'text/plain');
		assert.equal(await norm.text(), 'a\nb\nc');

		const view = new Uint8Array([33, 63]);
		const mixed = new mod.VirtualBlob([norm, view], null);
		view[0] = 0;
		assert.equal(await mixed.text(), 'a\nb\nc!?');

		const ab = await mixed.arrayBuffer();
		new Uint8Array(ab)[0] = 0;
		assert.equal(await mixed.text(), 'a\nb\nc!?');

		const b = await mixed.bytes();
		b[0] = 0;
		assert.equal((await mixed.bytes())[0], 97);

		const reader = mixed.stream().getReader();
		const chunks = [];
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(Buffer.from(value));
		}
		assert.equal(Buffer.concat(chunks).toString('utf8'), 'a\nb\nc!?');

		const sub = mixed.slice(-2, undefined, 'Application/Octet-Stream');
		assert.equal(sub.type, 'application/octet-stream');
		assert.equal(await sub.text(), '!?');
	} finally {
		await cleanup();
	}
});

test('VirtualFile handles null options, lastModified coercion, and webkitRelativePath', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const before = Date.now();
		const f1 = new mod.VirtualFile(['ok'], 'a.txt', null);
		const after = Date.now();
		assert.equal(f1.name, 'a.txt');
		assert.equal(f1.webkitRelativePath, '');
		assert.ok(f1.lastModified >= before && f1.lastModified <= after);

		const f2 = new mod.VirtualFile(['ok'], 'b.txt', {
			lastModified: 123.9,
			webkitRelativePath: 'dir/b.txt',
		});
		assert.equal(f2.lastModified, 123);
		assert.equal(f2.webkitRelativePath, 'dir/b.txt');

		const f3 = new mod.VirtualFile(['ok'], 'c.txt', { lastModified: NaN });
		assert.equal(f3.lastModified, 0);
	} finally {
		await cleanup();
	}
});
