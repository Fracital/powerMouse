import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function buildMediaLoadsWithStub() {
	const outDir = join(
		tmpdir(),
		`stomp-media-loads-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const stubPath = join(outDir, 'storeDB.mjs');
	const outFile = join(outDir, 'mediaLoads.mjs');
	writeFileSync(stubPath, makeFakeStoreSource(), 'utf8');
	await esbuild.build({
		entryPoints: ['src/server/mediaLoads.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
		plugins: [
			{
				name: 'stub-store-db',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
						path: pathToFileURL(stubPath).href,
						external: true,
					}));
				},
			},
		],
	});
	return {
		stub: await import(pathToFileURL(stubPath).href),
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeFakeStoreSource() {
	return `
export const state = {
	records: new Map(),
	puts: 0,
	gets: 0,
	deletes: 0,
	opens: 0,
	closed: 0,
	lastHooks: null,
	failOpen: false,
};

function makeDb() {
	return {
		async put(_store, value, key) {
			state.puts++;
			state.records.set(key, value);
		},
		async get(_store, key) {
			state.gets++;
			return state.records.get(key);
		},
		close() {
			state.closed++;
		},
		transaction(_store, _mode) {
			const keys = Array.from(state.records.keys());
			let idx = 0;
			const makeCursor = () => {
				if (idx >= keys.length) return null;
				const key = keys[idx];
				return {
					key,
					get value() {
						return state.records.get(key);
					},
					async delete() {
						state.deletes++;
						state.records.delete(key);
					},
					async continue() {
						idx++;
						return makeCursor();
					},
				};
			};
			return {
				done: Promise.resolve(),
				store: {
					async openCursor() {
						return makeCursor();
					},
					async getAllKeys(_query, count) {
						return Array.from(state.records.keys()).slice(0, count);
					},
					async delete(key) {
						state.deletes++;
						state.records.delete(key);
					},
				},
			};
		},
	};
}

export async function openStoreDB(_name, _version, hooks) {
	state.opens++;
	state.lastHooks = hooks;
	if (state.failOpen) throw new Error('idb unavailable');
	if (hooks?.upgrade) {
		hooks.upgrade({ createObjectStore() {} });
	}
	return makeDb();
}
`;
}

const KEPT = 2048;
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;

test('mediaLoads: falls back to memory when openStoreDB fails and retries open on next call', async () => {
	const { stub, mod, cleanup } = await buildMediaLoadsWithStub();
	try {
		stub.state.failOpen = true;
		await mod.recordCrossedMedia('https://proxy.example/r/mem-only.mp4#t=5');
		assert.equal(stub.state.opens, 1);
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/mem-only.mp4'),
			true,
		);
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/miss.mp4'),
			false,
		);
		assert.equal(stub.state.opens, 2);

		// Once IDB recovers, the next miss reopens and succeeds.
		stub.state.failOpen = false;
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/miss.mp4'),
			false,
		);
		assert.equal(stub.state.opens, 3);
	} finally {
		cleanup();
	}
});

test('mediaLoads: store fallback validates timestamps, prunes expired/overflow, and reopens after blocking/terminated', async () => {
	const outDir = join(
		tmpdir(),
		`stomp-media-loads-prune-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const stubPath = join(outDir, 'storeDB.mjs');
	const outFile = join(outDir, 'mediaLoads.mjs');
	writeFileSync(stubPath, makeFakeStoreSource(), 'utf8');
	await esbuild.build({
		entryPoints: ['src/server/mediaLoads.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
		plugins: [
			{
				name: 'stub-store-db',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
						path: pathToFileURL(stubPath).href,
						external: true,
					}));
				},
			},
		],
	});

	const origPerfNow = performance.now;
	const origDateNow = Date.now;
	let fakePerf = 0;
	const fakeNow = 1_700_000_000_000;
	performance.now = () => fakePerf;
	Date.now = () => fakeNow;
	try {
		const stub = await import(pathToFileURL(stubPath).href);
		const mod = await import(pathToFileURL(outFile).href);

		// Seed valid, expired, NaN, and non-number entries in the store.
		stub.state.records.set('https://proxy.example/r/fresh.mp4', fakeNow - 1000);
		stub.state.records.set(
			'https://proxy.example/r/expired.mp4',
			fakeNow - KEPT_MS - 1,
		);
		stub.state.records.set('https://proxy.example/r/nan.mp4', Number.NaN);
		stub.state.records.set('https://proxy.example/r/str.mp4', 'bad');

		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/fresh.mp4#t=2'),
			true,
		);
		// Second lookup is served from memory, so store gets does not increase.
		const getsAfterFirst = stub.state.gets;
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/fresh.mp4'),
			true,
		);
		assert.equal(stub.state.gets, getsAfterFirst);

		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/expired.mp4'),
			false,
		);
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/nan.mp4'),
			false,
		);
		assert.equal(
			await mod.mediaCrossed('https://proxy.example/r/str.mp4'),
			false,
		);

		// Duplicate recordCrossedMedia on an already-known URL does not re-put.
		const putsBefore = stub.state.puts;
		await mod.recordCrossedMedia('https://proxy.example/r/fresh.mp4#again');
		assert.equal(stub.state.puts, putsBefore);

		// Trigger blocking() and terminated() hooks; subsequent access reopens DB.
		const opensBefore = stub.state.opens;
		stub.state.lastHooks.blocking();
		await Promise.resolve();
		assert.equal(stub.state.closed, 1);

		await mod.recordCrossedMedia('https://proxy.example/r/after-block.mp4');
		assert.equal(stub.state.opens, opensBefore + 1);

		stub.state.lastHooks.terminated();
		// Advance past PRUNE_EVERY_MS so recordCrossedMedia runs prune().
		fakePerf = PRUNE_EVERY_MS + 10;
		await mod.recordCrossedMedia('https://proxy.example/r/trigger-prune.mp4');
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(stub.state.opens, opensBefore + 2);
		assert.equal(
			stub.state.records.has('https://proxy.example/r/expired.mp4'),
			false,
		);
		assert.equal(
			stub.state.records.has('https://proxy.example/r/nan.mp4'),
			false,
		);
		assert.equal(
			stub.state.records.has('https://proxy.example/r/str.mp4'),
			false,
		);
		assert.equal(
			stub.state.records.has('https://proxy.example/r/fresh.mp4'),
			true,
		);

		// Fill past KEPT (2048) to verify memory eviction of oldest entry.
		for (let i = 0; i < KEPT + 5; i++) {
			await mod.recordCrossedMedia(`https://proxy.example/r/cap-${i}.mp4`);
		}
		// Trigger overflow prune in store.
		fakePerf += PRUNE_EVERY_MS + 10;
		await mod.recordCrossedMedia('https://proxy.example/r/cap-final.mp4');
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(stub.state.records.size <= KEPT);
	} finally {
		performance.now = origPerfNow;
		Date.now = origDateNow;
		rmSync(outDir, { recursive: true, force: true });
	}
});
