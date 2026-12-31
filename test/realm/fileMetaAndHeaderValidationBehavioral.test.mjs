import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w529-beh-'));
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

test('VirtualFile normalizes lastModified and webkitRelativePath and supports null options', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fNull = new mod.VirtualFile(['abc'], 123, null);
		assert.equal(fNull.name, '123');
		assert.equal(fNull.size, 3);
		assert.equal(fNull.webkitRelativePath, '');
		assert.equal(typeof fNull.lastModified, 'number');

		const fTrunc = new mod.VirtualFile(['x'], 'a.txt', {
			lastModified: 1234.9,
			webkitRelativePath: 'dir/a.txt',
		});
		assert.equal(fTrunc.lastModified, 1234);
		assert.equal(fTrunc.webkitRelativePath, 'dir/a.txt');

		const fNan = new mod.VirtualFile(['x'], 'b.txt', {
			lastModified: Number.NaN,
		});
		assert.equal(fNan.lastModified, 0);

		const fInf = new mod.VirtualFile(['x'], 'c.txt', {
			lastModified: Number.POSITIVE_INFINITY,
		});
		assert.equal(fInf.lastModified, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualHeaders validates names/values and trims SP/HTAB edges', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const h = new mod.VirtualHeaders();
		h.set('X-Test', ' \t value  with  spaces \t ');
		assert.equal(h.get('x-test'), 'value  with  spaces');
		assert.equal(h.has('X-TEST'), true);

		assert.throws(() => h.set('Bad Header', 'ok'), TypeError);
		assert.throws(() => h.set('Bad:Name', 'ok'), TypeError);
		assert.throws(() => h.set('', 'ok'), TypeError);

		assert.throws(() => h.set('X-Null', 'a\0b'), TypeError);
		assert.throws(() => h.set('X-CR', 'a\rb'), TypeError);
		assert.throws(() => h.set('X-LF', 'a\nb'), TypeError);
		assert.throws(() => h.set('X-Wide', 'a\u0100b'), TypeError);

		h.delete('x-test');
		assert.equal(h.get('X-Test'), null);
	} finally {
		await cleanup();
	}
});

test('VirtualObjectURLRegistry validates VirtualBlob, scopes origin, and manages lifecycle', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const reg = new mod.VirtualObjectURLRegistry('https://app.example');
		assert.equal(reg.size, 0);
		assert.throws(() => reg.createObjectURL({}), TypeError);

		const b1 = new mod.VirtualBlob(['one'], { type: 'text/plain' });
		const b2 = new mod.VirtualBlob(['two']);
		const u1 = reg.createObjectURL(b1);
		const u2 = reg.createObjectURL(b2);
		assert.ok(u1.startsWith('blob:https://app.example/'));
		assert.notEqual(u1, u2);
		assert.equal(reg.size, 2);
		assert.equal(reg.resolve(u1), b1);
		assert.equal(reg.resolve('blob:missing'), null);

		reg.revokeObjectURL(u1);
		assert.equal(reg.size, 1);
		assert.equal(reg.resolve(u1), null);

		reg.clear();
		assert.equal(reg.size, 0);
		assert.equal(reg.resolve(u2), null);
	} finally {
		await cleanup();
	}
});
