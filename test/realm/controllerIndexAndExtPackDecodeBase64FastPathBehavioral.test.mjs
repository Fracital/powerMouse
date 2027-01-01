import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ci-pack-b64-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { decodeBase64 } from './src/base64.ts';
					export { packExtension } from './src/extensions/pack.ts';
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

test('packExtension round-trips generated PKCS#8 PEM through decodeBase64-backed fromPem', async () => {
	const { mod, dir } = await loadModules();
	try {
		const files = {
			'manifest.json': new TextEncoder().encode(
				JSON.stringify({
					manifest_version: 3,
					name: 'Test Ext',
					version: '1.0',
				}),
			),
		};
		const first = await mod.packExtension(files);
		assert.ok(first.key?.includes('-----BEGIN PRIVATE KEY-----'));
		const second = await mod.packExtension(files, first.key);
		assert.equal(second.id, first.id);
		assert.equal(second.key, null);
		assert.ok(second.crx.byteLength > 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
