import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w543-beh-'));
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

test('VirtualURLSearchParams validates sequence init, parses bare/empty pairs, and deletes by name+value', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualURLSearchParams([['only-one']]),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualURLSearchParams([['a', 'b', 'c']]),
			TypeError,
		);

		const bare = new mod.VirtualURLSearchParams('?a&&b=&=c&d=1');
		assert.deepEqual(Array.from(bare.entries()), [
			['a', ''],
			['b', ''],
			['', 'c'],
			['d', '1'],
		]);

		const fromRec = new mod.VirtualURLSearchParams({ n: 42, ok: true });
		assert.equal(fromRec.get('n'), '42');
		assert.equal(fromRec.get('ok'), 'true');

		const fromCopy = new mod.VirtualURLSearchParams(fromRec);
		fromCopy.append('n', '99');
		assert.deepEqual(fromRec.getAll('n'), ['42']);
		assert.deepEqual(fromCopy.getAll('n'), ['42', '99']);

		fromCopy.delete('n', '42');
		assert.deepEqual(fromCopy.getAll('n'), ['99']);
		fromCopy.delete('n');
		assert.equal(fromCopy.get('n'), null);
		assert.equal(fromCopy.size, 1);

		const fromSeq = new mod.VirtualURLSearchParams([
			['x', 1],
			['x', 2],
		]);
		assert.deepEqual(fromSeq.getAll('x'), ['1', '2']);
	} finally {
		await cleanup();
	}
});
