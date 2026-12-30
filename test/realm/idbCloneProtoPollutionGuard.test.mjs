import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-idb-proto-guard-'));
	const out = join(tempDir, 'mdnIndexedDbAndWorkers.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('IndexedDB cloneValue preserves own __proto__ property without altering prototype', async () => {
	const factory = new mod.VirtualIDBFactory();
	const db = await new Promise((res, rej) => {
		const req = factory.open('proto-test', 1);
		req.onupgradeneeded = () => {
			req.result.createObjectStore('s');
		};
		req.onsuccess = () => res(req.result);
		req.onerror = () => rej(req.error);
	});

	const input = JSON.parse('{"__proto__":{"polluted":1},"ok":true}');
	const stored = await new Promise((res, rej) => {
		const tx = db.transaction('s', 'readwrite');
		const store = tx.objectStore('s');
		store.put(input, 'k');
		const getReq = store.get('k');
		getReq.onsuccess = () => res(getReq.result);
		getReq.onerror = () => rej(getReq.error);
	});

	assert.equal(Object.getPrototypeOf(stored), Object.prototype);
	assert.equal(Object.prototype.hasOwnProperty.call(stored, '__proto__'), true);
	assert.deepEqual(stored['__proto__'], { polluted: 1 });
	assert.equal({}.polluted, undefined);
	assert.equal(stored.ok, true);
	db.close();
});
