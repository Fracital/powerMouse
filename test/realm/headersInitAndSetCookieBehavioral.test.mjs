import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w423-beh-'));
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

test('VirtualHeaders initializes from records, tuples, and copies with Set-Cookie isolation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualHeaders(null), TypeError);
		assert.throws(() => new mod.VirtualHeaders([['only-one']]), TypeError);

		const h = new mod.VirtualHeaders([
			['X-Custom', 'a'],
			['x-custom', 'b'],
			['Set-Cookie', 's1=1'],
			['set-cookie', 's2=2'],
		]);
		assert.equal(h.get('X-CUSTOM'), 'a, b');
		assert.equal(h.has('x-custom'), true);
		assert.equal(h.get('set-cookie'), 's1=1, s2=2');

		const cookies = h.getSetCookie();
		assert.deepEqual(cookies, ['s1=1', 's2=2']);
		cookies.push('mutated=1');
		assert.deepEqual(h.getSetCookie(), ['s1=1', 's2=2']);

		const copy = new mod.VirtualHeaders(h);
		assert.equal(copy.get('x-custom'), 'a, b');
		assert.deepEqual(copy.getSetCookie(), ['s1=1', 's2=2']);

		h.delete('SET-COOKIE');
		assert.equal(h.has('set-cookie'), false);
		assert.equal(h.get('set-cookie'), null);
		assert.deepEqual(h.getSetCookie(), []);

		const fromObj = new mod.VirtualHeaders({ 'Content-Type': 'text/plain' });
		assert.equal(fromObj.get('content-type'), 'text/plain');
		fromObj.set('content-type', 'application/json');
		assert.equal(fromObj.get('Content-Type'), 'application/json');
	} finally {
		await cleanup();
	}
});
