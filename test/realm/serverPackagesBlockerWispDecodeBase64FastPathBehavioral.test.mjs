import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-b64-dec3-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { decodeBase64 } from './src/base64.ts';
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

test('shared decodeBase64 matches atob byte loops across packages, wispWebTransport, and blocker sizes', async () => {
	const { mod, dir } = await loadModules();
	try {
		const ref = (b64) => {
			const bin = atob(b64);
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out;
		};
		for (const len of [0, 1, 2, 3, 32, 294, 4096, 32768]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 131 + 19) & 0xff;
			const b64 = Buffer.from(bytes).toString('base64');
			assert.deepEqual([...mod.decodeBase64(b64)], [...ref(b64)], `len=${len}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
