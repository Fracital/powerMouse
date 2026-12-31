import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCache() {
	const outDir = join(
		tmpdir(),
		`stomp-cache-split-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cache.mjs');
	await esbuild.build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function streamOf(chunks) {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

test('server cache: splitForStore short tee, long fan-out, page cancel erroring store, and clearsCache', async () => {
	const { mod, cleanup } = await loadCache();
	try {
		const enc = new TextEncoder();
		const payload = enc.encode('hello cache');

		// Short body (known content-length <= FINISHED_LENGTH) tees to all stores
		const [shortStores, shortPage] = mod.splitForStores(
			streamOf([payload]),
			new Headers({ 'content-length': String(payload.byteLength) }),
			2,
		);
		const [s0, s1, sp] = await Promise.all([
			new Response(shortStores[0]).text(),
			new Response(shortStores[1]).text(),
			new Response(shortPage).text(),
		]);
		assert.equal(s0, 'hello cache');
		assert.equal(s1, 'hello cache');
		assert.equal(sp, 'hello cache');

		// Long/unknown-length body fans out chunks as the page reads
		const c1 = enc.encode('chunk-one-');
		const c2 = enc.encode('chunk-two');
		const [longStore, longPage] = mod.splitForStore(
			streamOf([c1, c2]),
			new Headers(),
		);
		const [ls, lp] = await Promise.all([
			new Response(longStore).text(),
			new Response(longPage).text(),
		]);
		assert.equal(ls, 'chunk-one-chunk-two');
		assert.equal(lp, 'chunk-one-chunk-two');

		// Cancelling the page stream of a long body fails the store stream
		let sourceCancelled = false;
		const endless = new ReadableStream({
			pull(controller) {
				controller.enqueue(enc.encode('x'));
			},
			cancel() {
				sourceCancelled = true;
			},
		});
		const [cancelStore, cancelPage] = mod.splitForStore(endless, new Headers());
		const pageReader = cancelPage.getReader();
		const storeReader = cancelStore.getReader();
		await pageReader.read();
		await storeReader.read();
		await pageReader.cancel('stop');
		await assert.rejects(() => storeReader.read());
		assert.equal(sourceCancelled, true);

		// clearsCache checks exact quoted directives
		assert.equal(mod.clearsCache(null), false);
		assert.equal(mod.clearsCache('"cookies", "storage"'), false);
		assert.equal(mod.clearsCache('"cookies", "cache"'), true);
		assert.equal(mod.clearsCache(' "*" '), true);
		assert.equal(mod.clearsCache('"my-cache"'), false);
	} finally {
		cleanup();
	}
});
