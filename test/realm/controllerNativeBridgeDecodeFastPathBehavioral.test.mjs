import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-nb-dec-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { decodeNativeBody } from './src/controller/nativeBridge.ts';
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

test('decodeNativeBody uses shared decodeBase64 with exact parity across lengths', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.decodeNativeBody('').byteLength, 0);
		for (const len of [1, 2, 3, 4, 31, 32, 33, 47, 48, 49, 1024, 16384]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 97 + 0x55) & 0xff;
			const b64 = Buffer.from(bytes).toString('base64');
			assert.deepEqual(
				[...mod.decodeNativeBody(b64)],
				[...bytes],
				`len=${len}`,
			);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
