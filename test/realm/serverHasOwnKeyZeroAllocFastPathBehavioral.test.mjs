import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEdgeBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1016-beh-'));
	const out = path.join(dir, 'edgeBundle.mjs');
	await build({
		entryPoints: ['src/server/edgeBundle.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('server emptiness checks avoid Object.keys().length allocations', () => {
	const siteContext = readFileSync('src/server/siteContext.ts', 'utf8');
	const identityStates = readFileSync('src/server/identityStates.ts', 'utf8');
	const edgeBundle = readFileSync('src/server/edgeBundle.ts', 'utf8');
	const registry = readFileSync('src/server/extensions/registry.ts', 'utf8');

	assert.equal(siteContext.includes('Object.keys('), false);
	assert.equal(identityStates.includes('Object.keys(accounts).length'), false);
	assert.equal(/Object\.keys\([^)]*\)\.length/.test(edgeBundle), false);
	assert.equal(registry.includes('Object.keys(changes).length'), false);
	assert.ok(siteContext.includes('const hasHints = hasOwnKey(hints);'));
});

test('swCanHydrateSsrState respects own vs inherited keys on fnSources', async () => {
	const { dir, mod } = await loadEdgeBundle();
	try {
		assert.equal(mod.swCanHydrateSsrState({ heap: { fnSources: {} } }), true);
		assert.equal(
			mod.swCanHydrateSsrState({
				heap: { fnSources: Object.create({ inherited: 'x' }) },
			}),
			true,
		);
		assert.equal(
			mod.swCanHydrateSsrState({ heap: { fnSources: { f1: '() => 1' } } }),
			false,
		);
		const nullProto = Object.create(null);
		nullProto.f1 = '() => 1';
		assert.equal(
			mod.swCanHydrateSsrState({ heap: { fnSources: nullProto } }),
			false,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
