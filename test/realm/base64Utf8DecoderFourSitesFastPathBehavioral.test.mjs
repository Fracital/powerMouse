import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-b64-utf8-4-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { base64 as xorBase64 } from './src/xorWire.ts';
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

test('xorWire base64 and packExtension PEM encode pure ASCII base64 with utf-8 TextDecoder', async () => {
	const { mod, dir } = await loadModules();
	try {
		for (const len of [0, 1, 2, 3, 128, 129, 256, 1024, 16384]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 73 + 0x51) & 0xff;
			const expected = Buffer.from(bytes)
				.toString('base64')
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
			assert.equal(mod.xorBase64(bytes), expected, `len=${len}`);
		}

		const files = {
			'manifest.json': new TextEncoder().encode(
				JSON.stringify({
					manifest_version: 3,
					name: 'Utf8B64Test',
					version: '1.0',
				}),
			),
		};
		const first = await mod.packExtension(files);
		assert.ok(first.key?.includes('-----BEGIN PRIVATE KEY-----'));
		const second = await mod.packExtension(files, first.key);
		assert.equal(second.id, first.id);
		assert.equal(second.key, null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
