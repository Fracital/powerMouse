import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w549-beh-'));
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

test('virtualStructuredClone clones VirtualFile, VirtualBlob, Errors with cause, circular Map/Set, and shared view buffers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const f = new mod.VirtualFile(['hello'], 'doc.txt', {
			type: 'text/plain',
			lastModified: 1700000000000,
			webkitRelativePath: 'dir/doc.txt',
		});
		const fClone = mod.virtualStructuredClone(f);
		assert.notEqual(fClone, f);
		assert.ok(fClone instanceof mod.VirtualFile);
		assert.equal(fClone.name, 'doc.txt');
		assert.equal(fClone.type, 'text/plain');
		assert.equal(fClone.lastModified, 1700000000000);
		assert.equal(fClone.webkitRelativePath, 'dir/doc.txt');
		assert.equal(await fClone.text(), 'hello');

		const b = new mod.VirtualBlob(['abc'], {
			type: 'application/octet-stream',
		});
		const bClone = mod.virtualStructuredClone(b);
		assert.notEqual(bClone, b);
		assert.ok(bClone instanceof mod.VirtualBlob);
		assert.equal(bClone.type, 'application/octet-stream');
		assert.equal(await bClone.text(), 'abc');

		const de = new mod.VirtualDOMException('denied', 'SecurityError');
		const deClone = mod.virtualStructuredClone(de);
		assert.notEqual(deClone, de);
		assert.ok(deClone instanceof mod.VirtualDOMException);
		assert.equal(deClone.name, 'SecurityError');
		assert.equal(deClone.message, 'denied');
		assert.equal(deClone.code, 18);

		const cause = new RangeError('bad-range');
		const te = new TypeError('outer', { cause });
		const teClone = mod.virtualStructuredClone(te);
		assert.ok(teClone instanceof TypeError);
		assert.equal(teClone.message, 'outer');
		assert.ok(teClone.cause instanceof RangeError);
		assert.notEqual(teClone.cause, cause);
		assert.equal(teClone.cause.message, 'bad-range');

		const m = new Map();
		m.set('self', m);
		const mClone = mod.virtualStructuredClone(m);
		assert.notEqual(mClone, m);
		assert.equal(mClone.get('self'), mClone);

		const s = new Set();
		s.add(s);
		const sClone = mod.virtualStructuredClone(s);
		assert.notEqual(sClone, s);
		assert.equal(sClone.has(sClone), true);

		// Two views over the same ArrayBuffer share the cloned buffer.
		const ab = new ArrayBuffer(8);
		const v1 = new Uint8Array(ab, 0, 4);
		const v2 = new Uint8Array(ab, 2, 4);
		v1[2] = 77;
		const pair = mod.virtualStructuredClone({ v1, v2 });
		assert.equal(pair.v1.buffer, pair.v2.buffer);
		assert.notEqual(pair.v1.buffer, ab);
		assert.equal(pair.v2[0], 77);
		pair.v1[2] = 88;
		assert.equal(pair.v2[0], 88);
		assert.equal(v2[0], 77);
	} finally {
		await cleanup();
	}
});
