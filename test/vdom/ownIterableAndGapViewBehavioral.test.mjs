import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let ownMod;
let gapMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-own-gap-'));
	const ownOut = join(tmpDir, 'ownIterable.mjs');
	const gapOut = join(tmpDir, 'gapView.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/ownIterable.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: ownOut,
		}),
		esbuild.build({
			entryPoints: ['src/gapView.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: gapOut,
		}),
	]);
	ownMod = await import(pathToFileURL(ownOut).href);
	gapMod = await import(pathToFileURL(gapOut).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('ownIterable iterates native arrays, strings, Sets, Maps, and typed arrays independently of tampered prototypes', () => {
	const origArrIter = Array.prototype[Symbol.iterator];
	const origSetIter = Set.prototype[Symbol.iterator];
	const origMapIter = Map.prototype[Symbol.iterator];
	const origStrIter = String.prototype[Symbol.iterator];
	const set = new Set(['a', 'b']);
	const map = new Map([
		['k1', 1],
		['k2', 2],
	]);
	const typed = new Uint8Array([4, 5, 6]);
	try {
		Array.prototype[Symbol.iterator] = () => {
			throw new Error('tampered array iterator');
		};
		Set.prototype[Symbol.iterator] = () => {
			throw new Error('tampered set iterator');
		};
		Map.prototype[Symbol.iterator] = () => {
			throw new Error('tampered map iterator');
		};
		String.prototype[Symbol.iterator] = () => {
			throw new Error('tampered string iterator');
		};

		assert.deepEqual([...ownMod.ownIterable([1, 2, 3])], [1, 2, 3]);
		assert.deepEqual([...ownMod.ownIterable(set)], ['a', 'b']);
		assert.deepEqual([...ownMod.ownIterable('xy')], ['x', 'y']);
		assert.deepEqual([...ownMod.ownIterable(typed)], [4, 5, 6]);

		const pairs = [];
		for (const entry of ownMod.ownIterable(map, 2)) {
			const [k, v] = entry;
			pairs.push([k, v]);
		}
		assert.deepEqual(pairs, [
			['k1', 1],
			['k2', 2],
		]);

		// Custom iterables pass through untouched.
		const custom = {
			*[Symbol.iterator]() {
				yield 42;
			},
		};
		assert.equal(ownMod.ownIterable(custom), custom);
	} finally {
		Array.prototype[Symbol.iterator] = origArrIter;
		Set.prototype[Symbol.iterator] = origSetIter;
		Map.prototype[Symbol.iterator] = origMapIter;
		String.prototype[Symbol.iterator] = origStrIter;
	}
});

it('closeGapView deletes only the 5 gap-view own properties and leaves others intact', () => {
	const doc = {};
	for (const key of [
		'URL',
		'documentURI',
		'baseURI',
		'referrer',
		'domain',
		'customKeep',
	]) {
		Object.defineProperty(doc, key, {
			get: () => key,
			configurable: true,
		});
	}

	gapMod.closeGapView(doc);

	for (const key of ['URL', 'documentURI', 'baseURI', 'referrer', 'domain']) {
		assert.equal(Object.prototype.hasOwnProperty.call(doc, key), false);
	}
	assert.equal(Object.prototype.hasOwnProperty.call(doc, 'customKeep'), true);
	assert.equal(doc.customKeep, 'customKeep');
});
