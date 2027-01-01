import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-b64-utf8-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { base64url } from './src/transport/http3/dnsHttps.ts';
					export { inlineSourceMapComment } from './src/rewriter/sourceMap.ts';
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

test('dnsHttps base64url and sourceMap browser fallback decode pure ASCII base64 with utf-8 TextDecoder', async () => {
	const { mod, dir } = await loadModules();
	const RealBuffer = Buffer;
	const desc = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
	try {
		for (const len of [0, 1, 2, 3, 32, 256, 4096]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 89 + 0x37) & 0xff;
			const expected = RealBuffer.from(bytes)
				.toString('base64')
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/, '');
			assert.equal(mod.base64url(bytes), expected, `dnsHttps len=${len}`);
		}

		Object.defineProperty(globalThis, 'Buffer', {
			value: undefined,
			configurable: true,
			writable: true,
		});
		for (const count of [1, 2, 3, 50]) {
			const map = {
				version: 3,
				sources: ['app.js'],
				names: [],
				mappings: 'AAAA;'.repeat(count),
			};
			const prefix =
				'\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,';
			const got = mod.inlineSourceMapComment(map);
			assert.ok(got.startsWith(prefix));
			assert.equal(
				got.slice(prefix.length),
				RealBuffer.from(JSON.stringify(map), 'utf8').toString('base64'),
			);
		}
	} finally {
		if (desc) Object.defineProperty(globalThis, 'Buffer', desc);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
