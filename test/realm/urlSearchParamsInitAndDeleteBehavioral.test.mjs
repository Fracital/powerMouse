import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w487-beh-'));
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

test('VirtualURLSearchParams covers initializers, _bind/_resetFromQuery, and 2-arg delete', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(new mod.VirtualURLSearchParams().size, 0);
		assert.equal(new mod.VirtualURLSearchParams('').size, 0);

		const parsed = new mod.VirtualURLSearchParams('?a=1&&flag&b=hello+world');
		assert.equal(parsed.size, 3);
		assert.equal(parsed.get('a'), '1');
		assert.equal(parsed.get('flag'), '');
		assert.equal(parsed.get('b'), 'hello world');

		const copy = new mod.VirtualURLSearchParams(parsed);
		copy.append('c', '3');
		assert.equal(parsed.size, 3);
		assert.equal(copy.size, 4);

		const fromIter = new mod.VirtualURLSearchParams([
			['x', '1'],
			['x', '2'],
		]);
		assert.equal(fromIter.size, 2);

		assert.throws(
			() => new mod.VirtualURLSearchParams([['only-one']]),
			TypeError,
		);

		const fromObj = new mod.VirtualURLSearchParams({ k: 'v', n: 7 });
		assert.equal(fromObj.get('k'), 'v');
		assert.equal(fromObj.get('n'), '7');

		let changes = 0;
		fromIter._bind(() => {
			changes += 1;
		});
		fromIter.delete('x', '1');
		assert.equal(changes, 1);
		assert.deepEqual(fromIter.getAll('x'), ['2']);

		fromIter._resetFromQuery('?z=9');
		assert.equal(fromIter.size, 1);
		assert.equal(fromIter.get('z'), '9');
	} finally {
		await cleanup();
	}
});
