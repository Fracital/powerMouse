import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w406-beh-'));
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

test('VirtualStorageManager estimates dynamic usage and enforces allowPersist', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let used = 128;
		const deniedMgr = new mod.VirtualStorageManager({
			quota: 4096,
			usage: () => used,
			persisted: false,
			allowPersist: false,
		});
		assert.deepEqual(await deniedMgr.estimate(), { quota: 4096, usage: 128 });
		used = 512;
		assert.deepEqual(await deniedMgr.estimate(), { quota: 4096, usage: 512 });
		assert.equal(await deniedMgr.persisted(), false);
		assert.equal(await deniedMgr.persist(), false);
		assert.equal(await deniedMgr.persisted(), false);

		const allowedMgr = new mod.VirtualStorageManager({
			allowPersist: true,
		});
		assert.equal(await allowedMgr.persisted(), false);
		assert.equal(await allowedMgr.persist(), true);
		assert.equal(await allowedMgr.persisted(), true);
		assert.equal((await allowedMgr.estimate()).quota, 50 * 1024 * 1024);

		const clip = new mod.VirtualClipboard();
		assert.equal(await clip.readText(), '');
		await clip.writeText(42);
		assert.equal(await clip.readText(), '42');
	} finally {
		await cleanup();
	}
});

test('VirtualScreenOrientation locks angles, fires change, and rejects bad values', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const orient = new mod.VirtualScreenOrientation();
		assert.equal(orient.type, 'landscape-primary');
		assert.equal(orient.angle, 0);

		const changes = [];
		orient.addEventListener('change', (ev) => {
			changes.push([ev.target.type, ev.target.angle]);
		});

		await orient.lock('portrait-primary');
		await orient.lock('landscape-secondary');
		await orient.lock('portrait-secondary');
		await orient.lock('landscape-primary');
		assert.deepEqual(changes, [
			['portrait-primary', 90],
			['landscape-secondary', 180],
			['portrait-secondary', 270],
			['landscape-primary', 0],
		]);

		// Generic locks resolve without mutating angle or firing change.
		for (const generic of ['landscape', 'portrait', 'any', 'natural']) {
			await orient.lock(generic);
		}
		assert.equal(changes.length, 4);
		orient.unlock();

		await assert.rejects(
			() => orient.lock('upside-down-bogus'),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});
