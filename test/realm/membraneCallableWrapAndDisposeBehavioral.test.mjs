import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w450-beh-'));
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

test('CallableMembrane wraps functions bidirectionally, traps errors, and disposes cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const events = [];
		const host = mod.createHostMembraneAdapter('host');
		const realm = mod.createHostMembraneAdapter('realm');
		const membrane = new mod.CallableMembrane(host, realm, (ev) =>
			events.push(ev.type),
		);

		const realmAdd = (a, b) => a + b;
		const wrappedForHost = membrane.wrapForHost(realmAdd);
		assert.equal(wrappedForHost(3, 4), 7);

		const hostMul = (a, b) => a * b;
		const wrappedForRealm = membrane.wrapForRealm(hostMul);
		assert.equal(wrappedForRealm(5, 6), 30);

		const realmBoom = () => {
			throw new TypeError('inner-fail');
		};
		const safeBoom = membrane.wrapForHost(realmBoom);
		assert.throws(() => safeBoom(), /inner-fail/);

		const mapped = membrane.toHostError(new RangeError('out-of-range'));
		assert.ok(mapped instanceof Error);
		assert.ok(mapped.message.includes('out-of-range'));

		membrane.dispose();
		assert.throws(() => wrappedForHost(1, 2));
		assert.ok(events.length >= 1);
	} finally {
		await cleanup();
	}
});
