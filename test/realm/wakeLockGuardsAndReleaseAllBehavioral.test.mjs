import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w579-beh-'));
	const out = path.join(dir, 'wave3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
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

test('VirtualWakeLock enforces type/allowed guards and releaseAll survives throwing onrelease', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const wl = new mod.VirtualWakeLock(null);
		assert.equal(wl.activeCount, 0);

		await assert.rejects(() => wl.request('cpu'), TypeError);

		const s1 = await wl.request('screen');
		assert.equal(s1.type, 'screen');
		assert.equal(s1.released, false);
		assert.equal(wl.activeCount, 1);

		let s1Releases = 0;
		s1.onrelease = () => {
			s1Releases += 1;
		};
		assert.equal(typeof s1.onrelease, 'function');
		await s1.release();
		await s1.release();
		assert.equal(s1.released, true);
		assert.equal(s1Releases, 1);
		assert.equal(wl.activeCount, 0);

		wl.setAllowed(false);
		await assert.rejects(
			() => wl.request('screen'),
			(err) => err.name === 'NotAllowedError',
		);

		wl.setAllowed(true);
		const s2 = await wl.request('screen');
		const s3 = await wl.request('screen');
		assert.equal(wl.activeCount, 2);

		let s3Released = false;
		s2.onrelease = () => {
			throw new Error('release listener boom');
		};
		s3.onrelease = () => {
			s3Released = true;
		};

		await wl.releaseAll();
		assert.equal(s2.released, true);
		assert.equal(s3.released, true);
		assert.equal(s3Released, true);
		assert.equal(wl.activeCount, 0);
	} finally {
		await cleanup();
	}
});
