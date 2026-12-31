import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w449-beh-'));
	const out = path.join(dir, 'membrane.mjs');
	await build({
		entryPoints: ['src/realm/membrane.ts'],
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

test('isBoundaryPrimitive and extractSafeErrorMessage isolate cross-realm values safely', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		for (const p of [undefined, null, true, 42, 's', 1n, Symbol('k')]) {
			assert.equal(mod.isBoundaryPrimitive(p), true);
		}
		for (const np of [{}, [], () => {}, new Date()]) {
			assert.equal(mod.isBoundaryPrimitive(np), false);
		}

		assert.equal(mod.extractSafeErrorMessage('raw'), 'raw');
		assert.equal(mod.extractSafeErrorMessage(null), 'null');
		assert.equal(mod.extractSafeErrorMessage(undefined), 'undefined');
		assert.equal(
			mod.extractSafeErrorMessage({ name: 'TypeError', message: 'bad' }),
			'TypeError: bad',
		);
		assert.equal(
			mod.extractSafeErrorMessage({ message: 'only-msg' }),
			'only-msg',
		);
		assert.equal(mod.extractSafeErrorMessage({ name: 'OnlyName' }), 'OnlyName');

		const throwing = Object.defineProperty({}, 'message', {
			get() {
				throw new Error('trap');
			},
		});
		assert.equal(
			mod.extractSafeErrorMessage(throwing),
			'Cross-realm exception',
		);
		assert.equal(
			mod.extractSafeErrorMessage(Object.create(null)),
			'Cross-realm exception',
		);
	} finally {
		await cleanup();
	}
});
