import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RewriteCache } from './src/server/rewriteCache.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function installMemoryCaches() {
	const store = new Map();
	const fakeCache = {
		async keys() {
			return Array.from(store.keys()).map((u) => new Request(u));
		},
		async match(req) {
			const hit = store.get(typeof req === 'string' ? req : req.url);
			return hit ? hit.clone() : undefined;
		},
		async put(req, res) {
			store.set(typeof req === 'string' ? req : req.url, res.clone());
		},
		async delete(req) {
			return store.delete(typeof req === 'string' ? req : req.url);
		},
	};
	const prev = globalThis.caches;
	globalThis.caches = {
		async open() {
			return fakeCache;
		},
		async delete() {
			store.clear();
			return true;
		},
	};
	return () => {
		if (prev === undefined) {
			delete globalThis.caches;
		} else {
			globalThis.caches = prev;
		}
	};
}

test('RewriteCache.key produces deterministic 64-hex keys across the 32 KiB boundary', async () => {
	const { RewriteCache } = await loadModule();
	const rc = new RewriteCache();
	for (const len of [0, 100, 32768, 32769, 65536]) {
		const b1 = new Uint8Array(len);
		const b2 = new Uint8Array(len);
		if (len > 0) b2[len - 1] = 1;
		const k1 = await rc.key(['https://a.test/app.js', 'classic', 'v1'], b1);
		const k1Repeat = await rc.key(
			['https://a.test/app.js', 'classic', 'v1'],
			b1,
		);
		const kPart = await rc.key(['https://a.test/app.js', 'classic', 'v2'], b1);
		assert.match(k1, /^[0-9a-f]{64}$/);
		assert.equal(k1, k1Repeat);
		assert.notEqual(k1, kPart);
		if (len > 0) {
			const kBody = await rc.key(
				['https://a.test/app.js', 'classic', 'v1'],
				b2,
			);
			assert.notEqual(k1, kBody);
		}
	}
});

test('RewriteCache put, match, isEmpty, and clear round-trip cached script output', async () => {
	const restore = installMemoryCaches();
	try {
		const { RewriteCache } = await loadModule();
		const rc = new RewriteCache();
		assert.equal(await rc.isEmpty(), true);

		const key = await rc.key(
			['https://a.test/mod.js', 'module', 'v1'],
			new TextEncoder().encode('export const x = 1;'),
		);
		await rc.put(key, '/* rewritten */ export const x = 1;');
		assert.equal(await rc.isEmpty(), false);

		const hit = await rc.match(key);
		assert.ok(hit);
		assert.equal(await hit.text(), '/* rewritten */ export const x = 1;');

		await rc.clear();
		assert.equal(await rc.match(key), null);
	} finally {
		restore();
	}
});
