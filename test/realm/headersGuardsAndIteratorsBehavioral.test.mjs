import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w488-beh-'));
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

test('VirtualHeaders validates initializers, handles set-cookie, and iterates sorted pairs', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualHeaders(null), TypeError);
		assert.throws(() => new mod.VirtualHeaders('bad'), TypeError);
		assert.throws(() => new mod.VirtualHeaders([['only-one']]), TypeError);

		const h = new mod.VirtualHeaders({
			'X-Beta': '1',
			'x-alpha': 'a',
		});
		h.append('x-beta', '2');
		h.append('Set-Cookie', 's1=1');
		h.append('set-cookie', 's2=2');

		assert.equal(h.get('X-BETA'), '1, 2');
		assert.equal(h.get('set-cookie'), 's1=1, s2=2');
		assert.equal(h.has('set-cookie'), true);

		const sc = h.getSetCookie();
		assert.deepEqual(sc, ['s1=1', 's2=2']);
		sc.push('mutated');
		assert.deepEqual(h.getSetCookie(), ['s1=1', 's2=2']);

		assert.deepEqual(
			[...h.keys()],
			['set-cookie', 'set-cookie', 'x-alpha', 'x-beta'],
		);
		assert.deepEqual(
			[...h.entries()],
			[
				['set-cookie', 's1=1'],
				['set-cookie', 's2=2'],
				['x-alpha', 'a'],
				['x-beta', '1, 2'],
			],
		);

		h.set('set-cookie', 'only=1');
		assert.deepEqual(h.getSetCookie(), ['only=1']);
		h.delete('set-cookie');
		assert.equal(h.has('set-cookie'), false);
		assert.equal(h.get('set-cookie'), null);

		const copy = new mod.VirtualHeaders(h);
		assert.deepEqual(
			[...copy.entries()],
			[
				['x-alpha', 'a'],
				['x-beta', '1, 2'],
			],
		);
	} finally {
		await cleanup();
	}
});
