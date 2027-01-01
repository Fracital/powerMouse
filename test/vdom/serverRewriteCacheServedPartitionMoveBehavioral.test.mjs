import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadRewriteCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { RewriteCache } from './src/server/rewriteCache.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.RewriteCache;
}

function makeFakeCaches() {
	const entries = new Map();
	const cache = {
		async match(req) {
			const key = typeof req === 'string' ? req : req.url;
			const res = entries.get(key);
			return res ? res.clone() : undefined;
		},
		async put(req, res) {
			const key = typeof req === 'string' ? req : req.url;
			entries.set(key, res.clone());
		},
		async delete(req) {
			const key = typeof req === 'string' ? req : req.url;
			return entries.delete(key);
		},
		async keys() {
			return Array.from(entries.keys()).map((u) => new Request(u));
		},
	};
	return {
		entries,
		caches: {
			async open() {
				return cache;
			},
			async delete() {
				entries.clear();
				return true;
			},
		},
	};
}

test('putServed and matchServed move displaced partition entries under their digest', async () => {
	const RewriteCache = await loadRewriteCache();
	const fake = makeFakeCaches();
	const prevCaches = globalThis.caches;
	globalThis.caches = fake.caches;

	try {
		const rc = new RewriteCache();
		const url = 'https://proxy.example/stomp/js/app.js';
		const keyA = 'a'.repeat(64);
		const keyB = 'b'.repeat(64);

		// Pre-seed keyB under its digest so putServed deletes that copy once served under url.
		await rc.put(keyB, 'old-b-copy');
		assert.equal(await (await rc.match(keyB)).text(), 'old-b-copy');

		// First partition serves keyA under url (not awaited first to verify #pending barrier).
		const putA = rc.putServed(url, keyA, 'site-a', 'code-a', 6, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		const hitA = await rc.matchServed(url, keyA);
		await putA;
		assert.ok(hitA);
		assert.equal(await hitA.text(), 'code-a');
		assert.equal(await rc.matchServed(url, keyB), null);

		// Second partition serves keyB under the same url: keyA moves to its digest, keyB's digest copy is removed.
		await rc.putServed(url, keyB, 'site-b', 'code-b', 6, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		const hitB = await rc.matchServed(url, keyB);
		assert.ok(hitB);
		assert.equal(await hitB.text(), 'code-b');
		assert.equal(await rc.matchServed(url, keyA), null);

		const movedA = await rc.match(keyA);
		assert.ok(movedA);
		assert.equal(await movedA.text(), 'code-a');
		assert.equal(await rc.match(keyB), null);
	} finally {
		if (prevCaches === undefined) delete globalThis.caches;
		else globalThis.caches = prevCaches;
	}
});

test('putServed skips entries exceeding ENTRY_LIMIT (48 MiB)', async () => {
	const RewriteCache = await loadRewriteCache();
	const fake = makeFakeCaches();
	const prevCaches = globalThis.caches;
	globalThis.caches = fake.caches;

	try {
		const rc = new RewriteCache();
		const url = 'https://proxy.example/stomp/js/huge.js';
		const key = 'c'.repeat(64);
		await rc.putServed(url, key, 'site-c', 'x', 48 * 1024 * 1024 + 1, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		assert.equal(await rc.matchServed(url, key), null);
		assert.equal(fake.entries.size, 0);
	} finally {
		if (prevCaches === undefined) delete globalThis.caches;
		else globalThis.caches = prevCaches;
	}
});
