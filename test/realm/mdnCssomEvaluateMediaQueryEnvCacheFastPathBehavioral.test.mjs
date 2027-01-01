import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-mq-env-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { evaluateMediaQueryString } from './src/vdom/mdnCssomObservers.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('evaluateMediaQueryString caches merged envs with exact parity across default, repeated, alternating, and mutated viewports', async () => {
	const { mod, dir } = await loadModules();
	try {
		// Default (undefined and empty object).
		assert.equal(mod.evaluateMediaQueryString('(min-width: 1000px)'), true);
		assert.equal(mod.evaluateMediaQueryString('(min-width: 1000px)', {}), true);
		assert.equal(
			mod.evaluateMediaQueryString('(min-width: 1400px)', {}),
			false,
		);
		assert.equal(
			mod.evaluateMediaQueryString('(prefers-color-scheme: light)', {}),
			true,
		);

		// Repeated fresh literals with identical fields hit cache.
		for (let i = 0; i < 5; i++) {
			assert.equal(
				mod.evaluateMediaQueryString('(max-width: 600px)', { width: 500 }),
				true,
			);
			assert.equal(
				mod.evaluateMediaQueryString('(max-width: 600px)', { width: 800 }),
				false,
			);
			assert.equal(
				mod.evaluateMediaQueryString('(prefers-color-scheme: dark)', {
					colorScheme: 'dark',
				}),
				true,
			);
		}

		// Mutated viewport object is never served stale results.
		const mutable = { width: 400, colorScheme: 'light' };
		assert.equal(
			mod.evaluateMediaQueryString('(max-width: 600px)', mutable),
			true,
		);
		mutable.width = 900;
		assert.equal(
			mod.evaluateMediaQueryString('(max-width: 600px)', mutable),
			false,
		);
		mutable.colorScheme = 'dark';
		assert.equal(
			mod.evaluateMediaQueryString('(prefers-color-scheme: dark)', mutable),
			true,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
