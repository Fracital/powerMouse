import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w539-beh-'));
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

test('VirtualFormData guards filename on strings and preserves VirtualFile metadata on override', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fd = new mod.VirtualFormData();
		assert.throws(() => fd.append('k', 'str', 'f.txt'), TypeError);
		assert.throws(() => fd.set('k', 'str', 'f.txt'), TypeError);

		const orig = new mod.VirtualFile(['hello'], 'orig.txt', {
			type: 'text/plain',
			lastModified: 1700000000000,
		});
		fd.append('same', orig);
		assert.equal(fd.get('same'), orig);

		fd.append('renamed', orig, 'new.txt');
		const renamed = fd.get('renamed');
		assert.notEqual(renamed, orig);
		assert.ok(renamed instanceof mod.VirtualFile);
		assert.equal(renamed.name, 'new.txt');
		assert.equal(renamed.type, 'text/plain');
		assert.equal(renamed.lastModified, 1700000000000);
		assert.equal(await renamed.text(), 'hello');
	} finally {
		await cleanup();
	}
});

test('VirtualHeaders sorts keys while keeping set-cookie order and replaces cookies on set()', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const h = new mod.VirtualHeaders();
		h.append('z-last', '1');
		h.append('Set-Cookie', 'a=1');
		h.append('Set-Cookie', 'b=2');
		h.append('a-first', '0');

		assert.deepEqual(Array.from(h.entries()), [
			['a-first', '0'],
			['set-cookie', 'a=1'],
			['set-cookie', 'b=2'],
			['z-last', '1'],
		]);
		assert.deepEqual(Array.from(h.keys()), [
			'a-first',
			'set-cookie',
			'set-cookie',
			'z-last',
		]);
		assert.deepEqual(Array.from(h.values()), ['0', 'a=1', 'b=2', '1']);

		const seen = [];
		const ctx = { id: 'ctx' };
		h.forEach(function (v, k, parent) {
			assert.equal(parent, h);
			seen.push([this.id, k, v]);
		}, ctx);
		assert.equal(seen.length, 4);
		assert.deepEqual(seen[1], ['ctx', 'set-cookie', 'a=1']);

		h.set('set-cookie', 'only=1');
		assert.equal(h.has('set-cookie'), true);
		assert.deepEqual(h.getSetCookie(), ['only=1']);
	} finally {
		await cleanup();
	}
});
