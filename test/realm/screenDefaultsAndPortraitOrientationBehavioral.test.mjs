import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w435-beh-'));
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

test('VirtualScreen derives landscape/portrait orientation, availHeight clamp, and depths', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualScreen();
		assert.equal(def.width, 1920);
		assert.equal(def.height, 1080);
		assert.equal(def.availWidth, 1920);
		assert.equal(def.availHeight, 1040);
		assert.equal(def.colorDepth, 24);
		assert.equal(def.pixelDepth, 24);
		assert.ok(def.orientation instanceof mod.VirtualScreenOrientation);
		assert.equal(def.orientation.type, 'landscape-primary');
		assert.equal(def.orientation.angle, 0);

		const portrait = new mod.VirtualScreen({
			width: 390,
			height: 844,
			colorDepth: 30,
		});
		assert.equal(portrait.availHeight, 804);
		assert.equal(portrait.pixelDepth, 30);
		assert.equal(portrait.orientation.type, 'portrait-primary');

		const tiny = new mod.VirtualScreen({
			width: 20,
			height: 20,
			orientationType: 'landscape-secondary',
			orientationAngle: 180,
		});
		assert.equal(tiny.availHeight, 0);
		assert.equal(tiny.orientation.type, 'landscape-secondary');
		assert.equal(tiny.orientation.angle, 180);
	} finally {
		await cleanup();
	}
});
