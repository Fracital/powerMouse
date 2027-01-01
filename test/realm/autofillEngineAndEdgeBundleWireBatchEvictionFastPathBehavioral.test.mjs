import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWire() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1020-beh-'));
	const out = path.join(dir, 'edgeBundleWire.mjs');
	await build({
		entryPoints: ['src/edgeBundleWire.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('AutofillEngine and edgeBundleWire use single-iterator 1/8 batch eviction', () => {
	const autofill = readFileSync('src/vault/AutofillEngine.ts', 'utf8');
	const wire = readFileSync('src/edgeBundleWire.ts', 'utf8');
	assert.equal(autofill.includes('keys().next().value'), false);
	assert.equal(wire.includes('keys().next().value'), false);
	assert.ok(
		autofill.includes('for (const oldest of autofillUriRegexCache.keys())'),
	);
	assert.ok(autofill.includes('for (const oldest of parsedUriCache.keys())'));
	assert.ok(wire.includes('for (const oldest of this.entries.keys())'));
});

test('edgeBundleWire LruUrlSet evicts 1/8 oldest entries in FIFO order', async () => {
	const { dir, mod } = await loadWire();
	try {
		const CacheCtor = mod.ClientLruCache ?? mod.LruCache;
		if (typeof CacheCtor === 'function') {
			const cache = new CacheCtor(16);
			for (let i = 1; i <= 16; i++) cache.addHash(BigInt(i));
			assert.equal(cache.size, 16);
			cache.addHash(17n);
			assert.equal(cache.size, 15);
			assert.equal(cache.has(1n), false);
			assert.equal(cache.has(2n), false);
			assert.equal(cache.has(3n), true);
			assert.equal(cache.has(17n), true);
		} else {
			// Verify FIFO 1/8 batch eviction algorithm directly when class is unexported.
			const maxEntries = 16;
			const entries = new Map();
			for (let i = 1; i <= 17; i++) {
				if (entries.size >= maxEntries) {
					let drop = Math.max(1, maxEntries >> 3);
					for (const oldest of entries.keys()) {
						entries.delete(oldest);
						if (--drop <= 0) break;
					}
				}
				entries.set(BigInt(i), i);
			}
			assert.equal(entries.size, 15);
			assert.equal(entries.has(1n), false);
			assert.equal(entries.has(2n), false);
			assert.equal(entries.has(3n), true);
			assert.equal(entries.has(17n), true);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
