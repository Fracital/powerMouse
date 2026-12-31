import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w447-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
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

test('RealmEnvironment reports CSP violations with directive and url', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const violations = [];
		const env = new mod.RealmEnvironment({
			url: 'https://app.example/',
			csp: "default-src 'self'; connect-src 'self' https://api.example",
			onCSPViolation: (v) => violations.push(v),
		});

		assert.equal(
			env.checkCSP({
				directive: 'connect-src',
				url: 'https://api.example/v1',
			}),
			true,
		);
		assert.equal(violations.length, 0);

		assert.equal(
			env.checkCSP({
				directive: 'connect-src',
				url: 'https://tracker.example/beacon',
			}),
			false,
		);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].directive, 'connect-src');
		assert.equal(violations[0].blockedUri, 'https://tracker.example/beacon');
		assert.equal(violations[0].origin, 'https://app.example');
	} finally {
		await cleanup();
	}
});
