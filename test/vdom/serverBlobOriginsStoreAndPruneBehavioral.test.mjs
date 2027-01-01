import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

function makeFakeStoreSource() {
	return `
export const state = {
	records: new Map(),
	puts: 0,
	gets: 0,
	deletes: 0,
	opens: 0,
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
		async getAllKeys(_store, _query, count) {
			return Array.from(state.records.keys()).slice(0, count);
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
					delete(key) {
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
	if (state.failOpen) throw new Error('idb unavailable');
	if (hooks?.upgrade) hooks.upgrade({ createObjectStore() {} });
	return makeDb();
}
`;
}

async function buildBlobOriginsWithStub() {
	const outDir = join(
		tmpdir(),
		`stomp-blob-origins-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const stubPath = join(outDir, 'storeDB.mjs');
	const outFile = join(outDir, 'blobOrigins.mjs');
	writeFileSync(stubPath, makeFakeStoreSource(), 'utf8');
	await esbuild.build({
		entryPoints: ['src/server/blobOrigins.ts'],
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

const KEPT = 1024;
const PRUNE_EVERY_MS = 60_000;
const INLINE_KEPT_MS = 24 * 60 * 60 * 1000;

test('blobOrigins: store fallback, opaque null/bad origin, hash stripping, and minter/top lookups', async () => {
	const { stub, mod, cleanup } = await buildBlobOriginsWithStub();
	const hadSelf = 'self' in globalThis;
	const origSelf = globalThis.self;
	globalThis.self = {
		clients: {
			matchAll: async () => [{ id: 'live-1' }],
		},
	};
	try {
		// Seed entries directly into store to verify cold-start IDB read + memory caching.
		stub.state.records.set('blob:https://proxy.example/seeded', {
			origin: 'https://site.example',
			minter: 'live-1',
			at: Date.now(),
			top: 'https://outer.example',
		});
		stub.state.records.set('blob:https://proxy.example/opaque', {
			origin: 'null',
			minter: 'live-1',
			at: Date.now(),
		});
		stub.state.records.set('blob:https://proxy.example/bad', {
			origin: 'not a valid url',
			minter: '',
			at: Date.now(),
		});

		const originUrl = await mod.knownOriginOf(
			'blob:https://proxy.example/seeded#frag',
		);
		assert.equal(originUrl?.origin, 'https://site.example');
		assert.equal(
			await mod.knownMinterOf('blob:https://proxy.example/seeded'),
			'live-1',
		);
		assert.equal(
			await mod.knownTopSiteOf('blob:https://proxy.example/seeded'),
			'https://outer.example',
		);
		// All three calls used memory after the first store read.
		assert.equal(stub.state.gets, 1);

		// Opaque origin returns data:, URL whose origin is "null".
		const opaque = await mod.knownOriginOf('blob:https://proxy.example/opaque');
		assert.equal(opaque?.href, 'data:,');
		assert.equal(opaque?.origin, 'null');

		// Malformed origin returns null, inline empty minter returns null.
		assert.equal(
			await mod.knownOriginOf('blob:https://proxy.example/bad'),
			null,
		);
		assert.equal(
			await mod.knownMinterOf('blob:https://proxy.example/bad'),
			null,
		);
		assert.equal(
			await mod.knownTopSiteOf('blob:https://proxy.example/bad'),
			null,
		);
		assert.equal(
			await mod.knownOriginOf('blob:https://proxy.example/missing'),
			null,
		);
	} finally {
		if (hadSelf) globalThis.self = origSelf;
		else delete globalThis.self;
		cleanup();
	}
});

test('blobOrigins: prune drops dead minters and expired inline entries and enforces KEPT cap', async () => {
	const { stub, mod, cleanup } = await buildBlobOriginsWithStub();
	const hadSelf = 'self' in globalThis;
	const origSelf = globalThis.self;
	const origDateNow = Date.now;
	let fakeNow = 1_700_000_000_000;
	Date.now = () => fakeNow;
	globalThis.self = {
		clients: {
			matchAll: async () => [{ id: 'alive' }],
		},
	};
	try {
		mod.recordBlobOrigin(
			'blob:https://proxy.example/dead',
			'https://dead.example',
			'dead-client',
		);
		mod.recordBlobOrigin(
			'blob:https://proxy.example/alive',
			'https://alive.example',
			'alive',
		);
		mod.recordInlineOrigin(
			'https://proxy.example/inline:old#hash',
			'https://old.example',
		);
		// Let initial puts settle.
		await new Promise((r) => setTimeout(r, 10));

		// Advance past INLINE_KEPT_MS so inline:old expires, and record a fresh inline entry to trigger prune.
		fakeNow += INLINE_KEPT_MS + PRUNE_EVERY_MS;
		mod.recordInlineOrigin(
			'https://proxy.example/inline:fresh',
			'https://fresh.example',
		);
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(
			stub.state.records.has('blob:https://proxy.example/dead'),
			false,
		);
		assert.equal(
			stub.state.records.has('https://proxy.example/inline:old'),
			false,
		);
		assert.equal(
			stub.state.records.has('blob:https://proxy.example/alive'),
			true,
		);
		assert.equal(
			stub.state.records.has('https://proxy.example/inline:fresh'),
			true,
		);

		// Fill past KEPT (1024) and trigger another prune to verify store cap enforcement.
		for (let i = 0; i < KEPT + 5; i++) {
			mod.recordBlobOrigin(
				`blob:https://proxy.example/cap-${i}`,
				'https://cap.example',
				'alive',
			);
		}
		await new Promise((r) => setTimeout(r, 20));
		fakeNow += PRUNE_EVERY_MS + 10;
		mod.recordBlobOrigin(
			'blob:https://proxy.example/cap-trigger',
			'https://cap.example',
			'alive',
		);
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(stub.state.records.size <= KEPT);
	} finally {
		Date.now = origDateNow;
		if (hadSelf) globalThis.self = origSelf;
		else delete globalThis.self;
		cleanup();
	}
});

test('blobOrigins: openStoreDB failure degrades cleanly to memory-only', async () => {
	const { stub, mod, cleanup } = await buildBlobOriginsWithStub();
	const hadSelf = 'self' in globalThis;
	const origSelf = globalThis.self;
	globalThis.self = {
		clients: {
			matchAll: async () => [{ id: 'm1' }],
		},
	};
	try {
		stub.state.failOpen = true;
		mod.recordBlobOrigin(
			'blob:https://proxy.example/mem',
			'https://mem.example',
			'm1',
		);
		await new Promise((r) => setTimeout(r, 10));
		const opensAfterRecord = stub.state.opens;
		// record() triggers store() for put and for the initial prune().
		assert.ok(opensAfterRecord >= 1);
		assert.equal(
			(await mod.knownOriginOf('blob:https://proxy.example/mem'))?.origin,
			'https://mem.example',
		);
		assert.equal(
			await mod.knownOriginOf('blob:https://proxy.example/absent'),
			null,
		);
		assert.equal(stub.state.opens, opensAfterRecord + 1);
	} finally {
		if (hadSelf) globalThis.self = origSelf;
		else delete globalThis.self;
		cleanup();
	}
});
