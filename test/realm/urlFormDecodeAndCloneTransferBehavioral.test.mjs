import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w533-beh-'));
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

test('VirtualURLSearchParams decodes +, valid/invalid %XX, and raw surrogate pairs', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sp = new mod.VirtualURLSearchParams(
			'?a=hello+world&b=%41%62&c=%ZZ%2&d=\u{1f600}&e=100%',
		);
		assert.equal(sp.get('a'), 'hello world');
		assert.equal(sp.get('b'), 'Ab');
		assert.equal(sp.get('c'), '%ZZ%2');
		assert.equal(sp.get('d'), '\u{1f600}');
		assert.equal(sp.get('e'), '100%');

		// Leading '?' is optional and sort() preserves relative order for equal keys.
		const sp2 = new mod.VirtualURLSearchParams('z=1&a=first&a=second&m=3');
		sp2.sort();
		assert.deepEqual(Array.from(sp2.entries()), [
			['a', 'first'],
			['a', 'second'],
			['m', '3'],
			['z', '1'],
		]);
		assert.equal(sp2.size, 4);
	} finally {
		await cleanup();
	}
});

test('virtualStructuredClone rejects non-transferable and duplicate transfer entries with DataCloneError', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ab = new ArrayBuffer(8);
		assert.throws(
			() => mod.virtualStructuredClone(ab, { transfer: [{}] }),
			(err) =>
				err instanceof mod.VirtualDOMException && err.name === 'DataCloneError',
		);
		assert.throws(
			() => mod.virtualStructuredClone(ab, { transfer: [ab, ab] }),
			(err) =>
				err instanceof mod.VirtualDOMException && err.name === 'DataCloneError',
		);

		const view = new Uint8Array(ab);
		view[0] = 42;
		const cloned = mod.virtualStructuredClone({ buf: ab }, { transfer: [ab] });
		assert.equal(new Uint8Array(cloned.buf)[0], 42);
	} finally {
		await cleanup();
	}
});
