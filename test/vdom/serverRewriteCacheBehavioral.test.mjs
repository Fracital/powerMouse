import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-rewrite-cache-entry.mjs`;
const bundle = `${outDir}server-rewrite-cache.mjs`;

writeFileSync(
	entry,
	`export { RewriteCache } from ${JSON.stringify(`${root}src/server/rewriteCache.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { RewriteCache } = await import(pathToFileURL(bundle).href);

function installFakeCaches() {
	const map = new Map();
	const keyOf = (req) => (typeof req === 'string' ? req : req.url);
	const cache = {
		match: async (req) => map.get(keyOf(req))?.clone(),
		put: async (req, res) => {
			map.set(keyOf(req), res.clone());
		},
		delete: async (req) => map.delete(keyOf(req)),
		keys: async () => [...map.keys()].map((url) => new Request(url)),
	};
	globalThis.caches = {
		open: async () => cache,
	};
	return map;
}

test('RewriteCache hashes keys, caches blobs, and moves overwritten cross-partition served entries', async () => {
	installFakeCaches();
	const rc = new RewriteCache();
	assert.equal(await rc.isEmpty(), true);

	const body = new TextEncoder().encode('console.log(1);');
	const k1 = await rc.key(['https://a.example/x.js', 'classic', 'p1'], body);
	const k2 = await rc.key(['https://a.example/x.js', 'classic', 'p2'], body);
	assert.match(k1, /^[0-9a-f]{64}$/);
	assert.notEqual(k1, k2);
	assert.equal(
		k1,
		await rc.key(['https://a.example/x.js', 'classic', 'p1'], body),
	);

	await rc.put(k1, 'rewritten-1');
	assert.equal(await rc.isEmpty(), false);
	const blob1 = await rc.match(k1);
	assert.equal(await blob1?.text(), 'rewritten-1');
	assert.equal(await rc.match(k2), null);

	const url = 'https://proxy.example/stomp/1/script/x.js';
	await rc.putServed(url, k1, 'p1', 'served-p1', 9, {
		status: 200,
		statusText: 'OK',
		headers: new Headers({ 'content-type': 'text/javascript' }),
	});
	const hit1 = await rc.matchServed(url, k1);
	assert.equal(await hit1?.text(), 'served-p1');
	assert.equal(await rc.matchServed(url, k2), null);

	// Different partition overwrites served URL and moves old entry under digest k1
	await rc.putServed(url, k2, 'p2', 'served-p2', 9, {
		status: 200,
		statusText: 'OK',
		headers: new Headers({ 'content-type': 'text/javascript' }),
	});
	const hit2 = await rc.matchServed(url, k2);
	assert.equal(await hit2?.text(), 'served-p2');
	const moved = await rc.match(k1);
	assert.equal(await moved?.text(), 'served-p1');
});
