import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w527-beh-'));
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

test('VirtualStorageManager supports dynamic usage callback and allowPersist gating', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualStorageManager(null);
		assert.deepEqual(await def.estimate(), {
			quota: 50 * 1024 * 1024,
			usage: 0,
		});
		assert.equal(await def.persisted(), false);
		assert.equal(await def.persist(), false);
		assert.equal(await def.persisted(), false);

		let used = 128;
		const mgr = new mod.VirtualStorageManager({
			quota: 1024,
			usage: () => used,
			persisted: false,
			allowPersist: true,
		});
		assert.deepEqual(await mgr.estimate(), { quota: 1024, usage: 128 });
		used = 512;
		assert.deepEqual(await mgr.estimate(), { quota: 1024, usage: 512 });
		assert.equal(await mgr.persist(), true);
		assert.equal(await mgr.persisted(), true);
	} finally {
		await cleanup();
	}
});

test('VirtualClipboard reads empty array, writes mixed blobs and strings, and returns text/plain blob', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const clip = new mod.VirtualClipboard();
		assert.equal(await clip.readText(), '');
		assert.deepEqual(await clip.read(), []);

		await clip.write([
			new mod.VirtualBlob(['hello '], { type: 'text/plain' }),
			42,
			new mod.VirtualBlob(['!']),
		]);
		assert.equal(await clip.readText(), 'hello 42!');

		const blobs = await clip.read();
		assert.equal(blobs.length, 1);
		assert.equal(blobs[0].type, 'text/plain');
		assert.equal(await blobs[0].text(), 'hello 42!');

		await clip.writeText(12345);
		assert.equal(await clip.readText(), '12345');
	} finally {
		await cleanup();
	}
});
