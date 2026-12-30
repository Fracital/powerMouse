import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w385-beh-'));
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

test('RealmEnvironment checkCSP enforces directives and emits violations', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const violations = [];
		const env = new mod.RealmEnvironment({
			url: 'https://csp.example/page',
			csp: "default-src 'self'; script-src 'self' https://cdn.example",
			onCSPViolation: (ev) => violations.push(ev),
		});

		assert.equal(
			env.checkCSP({
				directive: 'script-src-elem',
				url: 'https://cdn.example/app.js',
			}),
			true,
		);
		assert.equal(
			env.checkCSP({
				directive: 'script-src-elem',
				url: 'https://evil.example/bad.js',
			}),
			false,
		);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].directive, 'script-src-elem');
		assert.equal(violations[0].blockedUri, 'https://evil.example/bad.js');
		assert.equal(violations[0].origin, 'https://csp.example');
		env.dispose();
		assert.equal(env.disposed, true);
	} finally {
		await cleanup();
	}
});

test('RealmEnvironment dispose cancels pending timers', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const env = new mod.RealmEnvironment({ url: 'https://t.example/' });
		let fired = false;
		env.setTimeout(() => {
			fired = true;
		}, 15);
		env.dispose();
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(fired, false);
	} finally {
		await cleanup();
	}
});
