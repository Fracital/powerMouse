import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadStompRealm() {
	const entry = path.resolve('src/realm/StompRealm.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { StompRealm, registerCompartmentStackSanitizer } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/StompRealm.ts vm timeout, freezeIntrinsics, cache eviction, and stack sanitizer', () => {
	it('enforces evalTimeoutMs in vm mode without breaking subsequent evals', async () => {
		const { StompRealm } = await loadStompRealm();
		const realm = new StompRealm({
			id: 'test-vm-timeout',
			isolationMode: 'vm',
			evalTimeoutMs: 50,
		});

		try {
			assert.equal(realm.stats().isolationMode, 'vm');
			assert.throws(() => realm.evaluate('while (true) {}'));
			assert.equal(realm.evaluate('21 * 2'), 42);
		} finally {
			realm.dispose();
		}
	});

	it('freezes realm intrinsics when freezeIntrinsics is enabled', async () => {
		const { StompRealm } = await loadStompRealm();
		const realm = new StompRealm({
			id: 'test-freeze',
			isolationMode: 'vm',
			freezeIntrinsics: true,
		});

		try {
			assert.equal(realm.evaluate('Object.isFrozen(Object.prototype)'), true);
			assert.equal(realm.evaluate('Object.isFrozen(Array.prototype)'), true);
			assert.equal(
				realm.evaluate(`
					'use strict';
					try {
						Object.prototype.polluted = 1;
						false;
					} catch {
						true;
					}
				`),
				true,
			);
		} finally {
			realm.dispose();
		}
	});

	it('bounds compile cache size by maxCacheEntries and registers stack sanitizers', async () => {
		const { StompRealm, registerCompartmentStackSanitizer } =
			await loadStompRealm();
		const realm = new StompRealm({
			id: 'test-evict',
			isolationMode: 'compartment',
			maxCacheEntries: 3,
		});

		try {
			for (let i = 0; i < 6; i++) {
				// Use scripts longer than 4 KiB to bypass the L1 short-script cache.
				const pad = '/*'.padEnd(4200, 'a') + '*/';
				assert.equal(realm.evaluate(`${pad} ${i}`), i);
			}
			assert.ok(realm.stats().cacheSize <= 3);
		} finally {
			realm.dispose();
		}

		const fakeGlobal = {};
		const sanitizer = (s) => s.replaceAll('secret', '[redacted]');
		registerCompartmentStackSanitizer(fakeGlobal, sanitizer);
		const map = globalThis[Symbol.for('stomp.compartment.stackSanitizers')];
		assert.equal(map.get(fakeGlobal), sanitizer);
	});
});
