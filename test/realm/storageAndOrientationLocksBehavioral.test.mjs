import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w484-beh-'));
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

test('VirtualStorageManager reports estimate and honors allowPersist', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualStorageManager(null);
		assert.deepEqual(await def.estimate(), {
			quota: 50 * 1024 * 1024,
			usage: 0,
		});
		assert.equal(await def.persisted(), false);
		assert.equal(await def.persist(), false);

		let used = 128;
		const dynamic = new mod.VirtualStorageManager({
			quota: 1024,
			usage: () => used,
			allowPersist: true,
		});
		assert.deepEqual(await dynamic.estimate(), { quota: 1024, usage: 128 });
		used = 512;
		assert.deepEqual(await dynamic.estimate(), { quota: 1024, usage: 512 });
		assert.equal(await dynamic.persisted(), false);
		assert.equal(await dynamic.persist(), true);
		assert.equal(await dynamic.persisted(), true);
	} finally {
		await cleanup();
	}
});

test('VirtualScreenOrientation lock maps angles, emits change, and guards invalid values', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const orient = new mod.VirtualScreenOrientation();
		assert.equal(orient.type, 'landscape-primary');
		assert.equal(orient.angle, 0);

		const seen = [];
		orient.onchange = () => seen.push(`${orient.type}:${orient.angle}`);

		await orient.lock('portrait-primary');
		await orient.lock('landscape-secondary');
		await orient.lock('portrait-secondary');
		await orient.lock('landscape-primary');
		assert.deepEqual(seen, [
			'portrait-primary:90',
			'landscape-secondary:180',
			'portrait-secondary:270',
			'landscape-primary:0',
		]);

		for (const generic of ['landscape', 'portrait', 'any', 'natural']) {
			await orient.lock(generic);
		}
		assert.equal(seen.length, 4);

		orient.unlock();
		assert.equal(orient.type, 'landscape-primary');

		await assert.rejects(
			() => orient.lock('upside-down-invalid'),
			(err) => err && err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});
