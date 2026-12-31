import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w540-beh-'));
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

test('VirtualHeaders validates init forms and manages append/delete/getSetCookie semantics', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualHeaders(null), TypeError);
		assert.throws(() => new mod.VirtualHeaders('invalid'), TypeError);
		assert.throws(() => new mod.VirtualHeaders(42), TypeError);
		assert.throws(() => new mod.VirtualHeaders([['only-one']]), TypeError);
		assert.throws(
			() => new mod.VirtualHeaders([['a', 'b', 'extra']]),
			TypeError,
		);

		// Sequence initializer and native Headers initializer.
		const fromSeq = new mod.VirtualHeaders([
			['X-Multi', '1'],
			['x-multi', '2'],
			['Set-Cookie', 'a=1'],
			['set-cookie', 'b=2'],
		]);
		assert.equal(fromSeq.get('x-multi'), '1, 2');
		assert.equal(fromSeq.get('set-cookie'), 'a=1, b=2');

		const cookies = fromSeq.getSetCookie();
		cookies.push('mutated=1');
		assert.deepEqual(fromSeq.getSetCookie(), ['a=1', 'b=2']);

		const fromNative = new mod.VirtualHeaders(
			new Headers([
				['content-type', 'text/plain'],
				['x-n', 'ok'],
			]),
		);
		assert.equal(fromNative.get('content-type'), 'text/plain');
		assert.equal(fromNative.get('X-N'), 'ok');

		// Copy constructor preserves separate set-cookie entries.
		const cloned = new mod.VirtualHeaders(fromSeq);
		assert.deepEqual(cloned.getSetCookie(), ['a=1', 'b=2']);

		cloned.delete('SET-COOKIE');
		assert.equal(cloned.has('set-cookie'), false);
		assert.equal(cloned.get('set-cookie'), null);
		assert.deepEqual(cloned.getSetCookie(), []);
		assert.deepEqual(fromSeq.getSetCookie(), ['a=1', 'b=2']);
	} finally {
		await cleanup();
	}
});
