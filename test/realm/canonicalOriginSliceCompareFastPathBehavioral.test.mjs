import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-origin-cmp-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { matchesCanonicalOrigin } from './src/inject/dom/modules/CSSOM.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
			plugins: [
				{
					name: 'virtual-stubs',
					setup(build) {
						build.onResolve(
							{ filter: /^stomp:(?:deferred-shared|rewriter-lib)$/ },
							(args) => ({ path: args.path, namespace: 'stub' }),
						);
						build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
							contents: 'export default {};',
							loader: 'js',
						}));
					},
				},
			],
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('matchesCanonicalOrigin compares canonical prefixes with slice equality and preserves null fallbacks', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://app.example.com/path?a=1',
				'https://app.example.com',
			),
			true,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://app.example.com',
				'https://app.example.com',
			),
			true,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://app.example.org/path',
				'https://app.example.com',
			),
			false,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'http://app.example.com/path',
				'https://app.example.com',
			),
			false,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://APP.example.com/path',
				'https://app.example.com',
			),
			null,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://app.example.com:8443/path',
				'https://app.example.com',
			),
			null,
		);
		assert.equal(
			mod.matchesCanonicalOrigin(
				'https://xn--/path',
				'https://app.example.com',
			),
			null,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
