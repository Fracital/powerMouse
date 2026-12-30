import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMembrane() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w389-beh-'));
	const out = path.join(dir, 'mem.mjs');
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

test('membrane isBoundaryPrimitive and extractSafeErrorMessage', async () => {
	const { mod, cleanup } = await loadMembrane();
	try {
		assert.equal(mod.isBoundaryPrimitive(null), true);
		assert.equal(mod.isBoundaryPrimitive(undefined), true);
		assert.equal(mod.isBoundaryPrimitive(42), true);
		assert.equal(mod.isBoundaryPrimitive('hi'), true);
		assert.equal(mod.isBoundaryPrimitive(true), true);
		assert.equal(mod.isBoundaryPrimitive(10n), true);
		assert.equal(mod.isBoundaryPrimitive({}), false);
		assert.equal(mod.isBoundaryPrimitive([]), false);

		assert.equal(mod.extractSafeErrorMessage(new Error('boom')), 'Error: boom');
		assert.equal(mod.extractSafeErrorMessage('raw'), 'raw');
		assert.equal(typeof mod.extractSafeErrorMessage(null), 'string');
	} finally {
		await cleanup();
	}
});

test('CallableMembrane enforces primitive/typed boundary and error wrapping', async () => {
	const { mod, cleanup } = await loadMembrane();
	try {
		const host = mod.createHostMembraneAdapter('host');
		const realm = mod.createHostMembraneAdapter('realm');
		const mem = new mod.CallableMembrane(host, realm);

		const wrapped = mem.wrapForHost((a, b) => a + b);
		assert.equal(wrapped(3, 4), 7);
		assert.throws(() => mem.wrapForHost({ not: 'callable' }), TypeError);
		assert.throws(() => mem.wrapForRealm({ not: 'callable' }), TypeError);

		const failing = mem.wrapForHost(() => {
			throw new TypeError('inner failure');
		});
		assert.throws(() => failing(), /inner failure/);

		mem.dispose();
		assert.throws(() => wrapped(1, 2), TypeError);
	} finally {
		await cleanup();
	}
});
