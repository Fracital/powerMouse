import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-compile-module-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/wasm/module.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { clearCompiledModuleCache, compileModule } = await import(
	pathToFileURL(bundlePath).href
);

const validWasmBytes = readFileSync(`${root}src/wasm/vdomCore.wasm`);
const origFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = origFetch;
	clearCompiledModuleCache();
});

describe('compileModule HTTP error and MIME fallback handling', () => {
	test('throws immediately on HTTP 404 without double-fetching', async () => {
		let fetchCount = 0;
		let bodyCancelled = false;
		globalThis.fetch = async () => {
			fetchCount++;
			return new Response(
				new ReadableStream({
					cancel() {
						bodyCancelled = true;
					},
				}),
				{
					status: 404,
					headers: { 'content-type': 'text/plain' },
				},
			);
		};

		await assert.rejects(
			() => compileModule('https://example.test/missing.wasm'),
			/HTTP 404/,
		);
		assert.equal(fetchCount, 1);
		assert.equal(bodyCancelled, true);
	});

	test('falls back to arrayBuffer compile when Content-Type is not application/wasm', async () => {
		let fetchCount = 0;
		globalThis.fetch = async () => {
			fetchCount++;
			return new Response(validWasmBytes, {
				status: 200,
				headers: { 'content-type': 'application/octet-stream' },
			});
		};

		const mod = await compileModule('https://example.test/wrong-mime.wasm');
		assert.ok(mod instanceof WebAssembly.Module);
		assert.equal(fetchCount, 1);
	});

	test('rethrows network error without double-fetching and evicts failed cache entry', async () => {
		let fetchCount = 0;
		const url = 'https://example.test/flaky.wasm';
		globalThis.fetch = async () => {
			fetchCount++;
			if (fetchCount === 1) throw new TypeError('network down');
			return new Response(validWasmBytes, {
				status: 200,
				headers: { 'content-type': 'application/wasm' },
			});
		};

		await assert.rejects(() => compileModule(url), /network down/);
		assert.equal(fetchCount, 1);

		const mod = await compileModule(url);
		assert.ok(mod instanceof WebAssembly.Module);
		assert.equal(fetchCount, 2);
	});
});
