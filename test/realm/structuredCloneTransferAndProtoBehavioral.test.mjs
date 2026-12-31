import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w496-beh-'));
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

test('virtualStructuredClone validates transfer list and preserves __proto__ and cycles', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => mod.virtualStructuredClone({}, { transfer: [{}] }),
			(err) => err && err.name === 'DataCloneError',
		);

		const dupBuf = new ArrayBuffer(4);
		assert.throws(
			() => mod.virtualStructuredClone(dupBuf, { transfer: [dupBuf, dupBuf] }),
			(err) => err && err.name === 'DataCloneError',
		);

		const ab = new ArrayBuffer(4);
		new Uint8Array(ab).set([1, 2, 3, 4]);
		const moved = mod.virtualStructuredClone(ab, { transfer: [ab] });
		assert.deepEqual(Array.from(new Uint8Array(moved)), [1, 2, 3, 4]);

		const withProto = Object.defineProperty({}, '__proto__', {
			value: { safe: true },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const clonedProto = mod.virtualStructuredClone(withProto);
		const desc = Object.getOwnPropertyDescriptor(clonedProto, '__proto__');
		assert.ok(desc);
		assert.deepEqual(desc.value, { safe: true });

		const cyc = { name: 'root' };
		cyc.self = cyc;
		const clonedCyc = mod.virtualStructuredClone(cyc);
		assert.equal(clonedCyc.name, 'root');
		assert.equal(clonedCyc.self, clonedCyc);
		assert.notEqual(clonedCyc, cyc);
	} finally {
		await cleanup();
	}
});
