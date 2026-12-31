import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w544-beh-'));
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

test('VirtualURLSearchParams covers has(name, value), set() order, encode, forEach, and change notifications', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sp = new mod.VirtualURLSearchParams('a=1&b=2&a=3');
		let changes = 0;
		sp._bind(() => {
			changes++;
		});

		assert.equal(sp.has('a'), true);
		assert.equal(sp.has('a', '3'), true);
		assert.equal(sp.has('a', '999'), false);
		assert.equal(sp.has('missing'), false);

		sp.set('a', '10');
		assert.deepEqual(Array.from(sp), [
			['a', '10'],
			['b', '2'],
		]);
		assert.deepEqual(Array.from(sp.keys()), ['a', 'b']);
		assert.deepEqual(Array.from(sp.values()), ['10', '2']);
		assert.equal(changes, 1);

		sp.append('msg', 'hi there! -_.*');
		assert.equal(sp.toString(), 'a=10&b=2&msg=hi+there%21+-_.*');
		assert.equal(changes, 2);

		sp.sort();
		sp.delete('b');
		assert.equal(changes, 4);

		const ctx = { tag: 'ok' };
		const visited = [];
		sp.forEach(function (v, k, parent) {
			assert.equal(parent, sp);
			visited.push([this.tag, k, v]);
		}, ctx);
		assert.deepEqual(visited, [
			['ok', 'a', '10'],
			['ok', 'msg', 'hi there! -_.*'],
		]);
	} finally {
		await cleanup();
	}
});
