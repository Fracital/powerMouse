import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-nb-sm-b64-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { nativeFetch, decodeNativeBody } from './src/controller/nativeBridge.ts';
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

test('nativeBridge encodeBase64 uses shared encodeBase64 with exact UTF-8 and binary parity', async () => {
	const { mod, dir } = await loadModules();
	const prev = globalThis.__stompNative;
	const seen = [];
	globalThis.__stompNative = {
		version: '1',
		stats: async () => ({
			threads: 1,
			active: 0,
			queued: 0,
			completed: 0,
			failed: 0,
			rssKb: 0,
			uptimeMs: 0,
		}),
		runtime: async () => null,
		fetch: async (req) => {
			seen.push(req.bodyBase64);
			return {
				ok: true,
				status: 200,
				finalUrl: req.url,
				contentType: 'text/plain',
				headers: {},
				bodyBase64: '',
				elapsedMs: 1,
				workerTid: 1,
				error: null,
			};
		},
		batchFetch: async () => [],
	};
	try {
		await mod.nativeFetch('https://example.com', { body: 'hello café 🔑' });
		assert.equal(
			seen[0],
			Buffer.from('hello café 🔑', 'utf8').toString('base64'),
		);
		const bin = new Uint8Array(1024);
		for (let i = 0; i < bin.length; i++) bin[i] = (i * 73 + 17) & 0xff;
		await mod.nativeFetch('https://example.com', { body: bin });
		assert.equal(seen[1], Buffer.from(bin).toString('base64'));
		assert.deepEqual([...mod.decodeNativeBody(seen[1])], [...bin]);
	} finally {
		if (prev === undefined) delete globalThis.__stompNative;
		else globalThis.__stompNative = prev;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('inlineSourceMapComment browser fallback matches Buffer base64 across remainders', async () => {
	const { mod, dir } = await loadModules();
	const RealBuffer = Buffer;
	const desc = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
	try {
		const map = {
			version: 3,
			sources: ['a.js'],
			names: [],
			mappings: 'AAAA',
		};
		const expected = `\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(map), 'utf8').toString('base64')}`;
		assert.equal(mod.inlineSourceMapComment(map), expected);

		Object.defineProperty(globalThis, 'Buffer', {
			value: undefined,
			configurable: true,
			writable: true,
		});
		for (const pad of ['', 'a', 'ab']) {
			const m = {
				version: 3,
				sources: [`file-${pad}.js`],
				names: [],
				mappings: 'AAAA',
			};
			const got = mod.inlineSourceMapComment(m);
			const prefix =
				'\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,';
			assert.ok(got.startsWith(prefix));
			const decoded = RealBuffer.from(
				got.slice(prefix.length),
				'base64',
			).toString('utf8');
			assert.equal(decoded, JSON.stringify(m));
		}
	} finally {
		if (desc) Object.defineProperty(globalThis, 'Buffer', desc);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
