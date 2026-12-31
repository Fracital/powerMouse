import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w550-beh-'));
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

test('virtualStructuredClone handles sparse arrays, boxed primitives, null-proto objects, and __proto__ keys', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// Sparse array preserves holes and named own properties.
		const sparse = new Array(4);
		sparse[1] = 'x';
		sparse.extra = 9;
		Object.defineProperty(sparse, '__proto__', {
			value: { safe: true },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const sClone = mod.virtualStructuredClone(sparse);
		assert.equal(sClone.length, 4);
		assert.equal(0 in sClone, false);
		assert.equal(sClone[1], 'x');
		assert.equal(sClone.extra, 9);
		assert.equal(Object.getPrototypeOf(sClone), Array.prototype);
		assert.deepEqual(
			Object.getOwnPropertyDescriptor(sClone, '__proto__').value,
			{ safe: true },
		);

		// Boxed primitives clone as distinct instances.
		const bObj = new Boolean(false);
		const nObj = new Number(42);
		const strObj = new String('hi');
		const bClone = mod.virtualStructuredClone(bObj);
		const nClone = mod.virtualStructuredClone(nObj);
		const strClone = mod.virtualStructuredClone(strObj);
		assert.notEqual(bClone, bObj);
		assert.ok(bClone instanceof Boolean);
		assert.equal(bClone.valueOf(), false);
		assert.notEqual(nClone, nObj);
		assert.ok(nClone instanceof Number);
		assert.equal(nClone.valueOf(), 42);
		assert.notEqual(strClone, strObj);
		assert.ok(strClone instanceof String);
		assert.equal(strClone.valueOf(), 'hi');

		// Null-prototype objects stay null-prototype; own __proto__ stays data property.
		const np = Object.create(null);
		np.a = 1;
		const npClone = mod.virtualStructuredClone(np);
		assert.equal(Object.getPrototypeOf(npClone), null);
		assert.equal(npClone.a, 1);

		const plain = {};
		Object.defineProperty(plain, '__proto__', {
			value: { polluted: false },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const pClone = mod.virtualStructuredClone(plain);
		assert.equal(Object.getPrototypeOf(pClone), Object.prototype);
		assert.equal(pClone.polluted, undefined);
		assert.deepEqual(
			Object.getOwnPropertyDescriptor(pClone, '__proto__').value,
			{ polluted: false },
		);
	} finally {
		await cleanup();
	}
});
