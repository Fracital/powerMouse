import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let ocMod;
let trMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-e1223-'));
	const ocOut = join(tmpDir, 'ownCollections.mjs');
	const trOut = join(tmpDir, 'trusted.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/inject/ownCollections.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: ocOut,
		}),
		esbuild.build({
			entryPoints: ['src/inject/trusted.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: trOut,
		}),
	]);
	ocMod = await import(pathToFileURL(ocOut).href);
	trMod = await import(pathToFileURL(trOut).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('ownCollections stay isolated when WeakMap, Map, and Set prototypes are poisoned', () => {
	const origWeakGet = WeakMap.prototype.get;
	const origMapGet = Map.prototype.get;
	const origSetHas = Set.prototype.has;
	const key = {};
	const wm = new ocMod.OwnWeakMap();
	const lm = new ocMod.LazyMap();
	const ls = new ocMod.LazySet();
	wm.set(key, 'secret');
	lm.set('k', 'value');
	ls.add('item');

	try {
		WeakMap.prototype.get = () => 'poisoned';
		Map.prototype.get = () => 'poisoned';
		Set.prototype.has = () => false;

		assert.equal(wm.get(key), 'secret');
		assert.equal(wm.has(key), true);
		assert.equal(lm.get('k'), 'value');
		assert.equal(ls.has('item'), true);
		assert.equal(ls.has('missing'), false);
	} finally {
		WeakMap.prototype.get = origWeakGet;
		Map.prototype.get = origMapGet;
		Set.prototype.has = origSetHas;
	}
});

it('trusted.ts tracks own injector markup hashes and asParsed element scoping', () => {
	const markup = '<style>body{color:red}</style>';
	assert.equal(trMod.isOwnInjector(markup), false);
	trMod.markOwnInjector(markup);
	assert.equal(trMod.isOwnInjector(markup), true);
	assert.equal(trMod.isOwnInjector('<style>body{color:blue}</style>'), false);

	const el = {};
	const other = {};
	assert.equal(trMod.isParsed(el), false);
	const result = trMod.asParsed(el, () => {
		assert.equal(trMod.isParsed(el), true);
		assert.equal(trMod.isParsed(other), false);
		return 7;
	});
	assert.equal(result, 7);
	assert.equal(trMod.isParsed(el), false);
});
