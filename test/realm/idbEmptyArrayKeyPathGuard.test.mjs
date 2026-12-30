import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModule() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-idb-empty-kp-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('createObjectStore and createIndex reject empty array keyPath with SyntaxError', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		const factory = new mod.VirtualIDBFactory('https://example.com');
		const openReq = factory.open('empty-kp-db', 1);
		await new Promise((resolve, reject) => {
			openReq.addEventListener('upgradeneeded', () => {
				const db = openReq.result;
				assert.throws(
					() => db.createObjectStore('bad', { keyPath: [] }),
					(err) => err && err.name === 'SyntaxError',
				);
				assert.throws(
					() =>
						db.createObjectStore('badAuto', {
							keyPath: [],
							autoIncrement: true,
						}),
					(err) => err && err.name === 'SyntaxError',
				);
				const store = db.createObjectStore('ok', { keyPath: 'id' });
				assert.throws(
					() => store.createIndex('badIdx', []),
					(err) => err && err.name === 'SyntaxError',
				);
				assert.throws(
					() => store.createIndex('badMulti', [], { multiEntry: true }),
					(err) => err && err.name === 'SyntaxError',
				);
				const validIdx = store.createIndex('byPair', ['x', 3]);
				assert.deepEqual(validIdx.keyPath, ['x', '3']);
			});
			openReq.addEventListener('success', resolve);
			openReq.addEventListener('error', () => reject(openReq.error));
		});
		openReq.result.close();
	} finally {
		await cleanup();
	}
});
