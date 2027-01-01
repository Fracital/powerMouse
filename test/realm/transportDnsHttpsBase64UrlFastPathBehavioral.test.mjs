import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-dnsh-b64url-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { base64url } from './src/transport/http3/dnsHttps.ts';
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

test('dnsHttps base64url matches unpadded RFC 4648 base64url across remainders and binary bytes', async () => {
	const { mod, dir } = await loadModules();
	try {
		const ref = (bytes) =>
			Buffer.from(bytes)
				.toString('base64')
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');

		for (const len of [0, 1, 2, 3, 4, 5, 31, 32, 33, 256, 1024]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 73 + 0x81) & 0xff;
			assert.equal(mod.base64url(bytes), ref(bytes), `len=${len}`);
		}
		assert.equal(
			mod.base64url(new Uint8Array([0xfb, 0xff, 0xfe])),
			ref(new Uint8Array([0xfb, 0xff, 0xfe])),
		);
		assert.equal(mod.base64url(new Uint8Array([0xfb, 0xff])), '-_8');
		assert.equal(mod.base64url(new Uint8Array([0xff])), '_w');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
