import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadSyncFrozen() {
	const outDir = join(
		tmpdir(),
		`stomp-sync-frozen-seed-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'syncFrozen.mjs');
	await esbuild.build({
		entryPoints: ['src/server/syncFrozen.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server syncFrozen: knowSyncFrozen, learnSyncFrozen, and syncSeed first-party + partitioned', async () => {
	const { mod, cleanup } = await loadSyncFrozen();
	try {
		assert.equal(mod.syncFrozen(), undefined);

		const kept = [];
		const cookies = {
			get: async (_href, opts) =>
				opts?.partitionKey
					? [{ name: 'p', value: '1' }]
					: [{ name: 'f', value: '2' }],
		};
		const storage = {
			localStorage: { getAll: async (key) => ({ ls: key }) },
			sessionStorage: {
				getAll: async () => {
					throw new Error('boom');
				},
			},
		};

		// Before frozen is known, syncSeed returns undefined
		assert.equal(
			await mod.syncSeed(
				new URL('https://app.example/'),
				'https://app.example',
				false,
				cookies,
				storage,
			),
			undefined,
		);

		mod.knowSyncFrozen(
			undefined,
			async () => true,
			(v) => kept.push(v),
		);
		await mod.learnSyncFrozen();
		// Give the background microtask a tick if running on non-WebKit
		await new Promise((r) => setTimeout(r, 10));

		assert.equal(mod.syncFrozen(), true);
		assert.deepEqual(kept, [true]);

		// First-party seed
		const first = await mod.syncSeed(
			new URL('https://app.example/page'),
			'https://app.example',
			false,
			cookies,
			storage,
		);
		assert.equal(first?.key, 'https://app.example');
		assert.deepEqual(first?.cookies, [{ name: 'f', value: '2' }]);
		assert.deepEqual(first?.local, { ls: 'https://app.example' });
		assert.equal(first?.session, undefined);

		// Cross-site partitioned seed
		const part = await mod.syncSeed(
			new URL('https://sub.frame.example/embed'),
			'https://top.example',
			true,
			cookies,
			storage,
		);
		assert.equal(part?.key.includes('^'), true);
		assert.deepEqual(part?.cookies, [{ name: 'p', value: '1' }]);
	} finally {
		cleanup();
	}
});
