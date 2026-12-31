import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w497-beh-'));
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

test('VirtualObjectURLRegistry enforces VirtualBlob guard, size, revoke, and clear', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const reg = new mod.VirtualObjectURLRegistry();
		assert.equal(reg.size, 0);
		assert.throws(() => reg.createObjectURL({}), TypeError);

		const b1 = new mod.VirtualBlob(['a']);
		const b2 = new mod.VirtualBlob(['b']);
		const u1 = reg.createObjectURL(b1);
		const u2 = reg.createObjectURL(b2);
		assert.ok(u1.startsWith('blob:null/'));
		assert.notEqual(u1, u2);
		assert.equal(reg.size, 2);
		assert.equal(reg.resolve(u1), b1);

		reg.revokeObjectURL(u1);
		assert.equal(reg.resolve(u1), null);
		assert.equal(reg.size, 1);

		reg.clear();
		assert.equal(reg.size, 0);
		assert.equal(reg.resolve(u2), null);
	} finally {
		await cleanup();
	}
});

test('VirtualScreen defaults, availHeight clamp, pixelDepth, and auto orientation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualScreen(null);
		assert.equal(def.width, 1920);
		assert.equal(def.height, 1080);
		assert.equal(def.availHeight, 1040);
		assert.equal(def.colorDepth, 24);
		assert.equal(def.pixelDepth, 24);
		assert.equal(def.orientation.type, 'landscape-primary');

		const portrait = new mod.VirtualScreen({
			width: 390,
			height: 30,
			colorDepth: 32,
		});
		assert.equal(portrait.availHeight, 0);
		assert.equal(portrait.pixelDepth, 32);

		const tall = new mod.VirtualScreen({ width: 390, height: 844 });
		assert.equal(tall.orientation.type, 'portrait-primary');
	} finally {
		await cleanup();
	}
});
