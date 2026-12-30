import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('lazyInterface: defers make(), records key order, supports settle/write/undefined/throw', async () => {
	const { lazyInterface } = await bundleAndImport(
		'src/inject/dom/lazyInterface.ts',
	);

	const makeClient = (global) => ({
		global,
		lazyGlobals: new Map(),
		globalKeyAfter: new Map(),
	});

	// 1. Deferred read resolves once and turns into a writable data property.
	const g1 = { Before: 1, Target: 'placeholder' };
	const c1 = makeClient(g1);
	let calls = 0;
	const madeValue = { name: 'TargetIface' };
	lazyInterface(c1, 'Target', () => {
		calls++;
		return madeValue;
	});
	assert.equal(calls, 0);
	assert.equal(c1.lazyGlobals.has('Target'), true);
	assert.equal(c1.globalKeyAfter.get('Target'), 'Before');

	assert.equal(g1.Target, madeValue);
	assert.equal(g1.Target, madeValue);
	assert.equal(calls, 1);
	assert.equal(c1.lazyGlobals.has('Target'), false);
	const desc = Object.getOwnPropertyDescriptor(g1, 'Target');
	assert.equal(desc.value, madeValue);
	assert.equal(desc.writable, true);
	assert.equal(desc.enumerable, false);
	assert.equal(desc.configurable, true);

	// 2. Returned settle function bypasses make().
	const g2 = { Foo: 0 };
	const c2 = makeClient(g2);
	let calls2 = 0;
	const settle = lazyInterface(c2, 'Foo', () => {
		calls2++;
		return 'from-make';
	});
	settle('from-settle');
	assert.equal(g2.Foo, 'from-settle');
	assert.equal(calls2, 0);

	// 3. Page write before read keeps the page's value without calling make().
	const g3 = { Bar: 0 };
	const c3 = makeClient(g3);
	let calls3 = 0;
	lazyInterface(c3, 'Bar', () => {
		calls3++;
		return 'from-make';
	});
	g3.Bar = 'page-own';
	assert.equal(g3.Bar, 'page-own');
	assert.equal(calls3, 0);

	// 4. Returning undefined or throwing deletes the global.
	const g4 = { Missing: 0, Broken: 0 };
	const c4 = makeClient(g4);
	lazyInterface(c4, 'Missing', () => undefined);
	lazyInterface(c4, 'Broken', () => {
		throw new Error('no iface');
	});
	assert.equal(g4.Missing, undefined);
	assert.equal('Missing' in g4, false);
	assert.equal(g4.Broken, undefined);
	assert.equal('Broken' in g4, false);
});

test('adReplace: matchIabSlot maps desktop and mobile dimensions to IAB slots', async () => {
	const { matchIabSlot } = await bundleAndImport('src/inject/dom/adReplace.ts');

	assert.equal(matchIabSlot(100, 100, 1280), null);
	assert.equal(matchIabSlot(NaN, 100, 1280), null);

	assert.deepEqual(matchIabSlot(320, 50, 390), {
		kind: 'mobile-banner',
		width: 320,
		height: 50,
	});
	assert.deepEqual(matchIabSlot(300, 250, 390), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.equal(matchIabSlot(200, 200, 390), null);

	assert.deepEqual(matchIabSlot(970, 250, 1280), {
		kind: 'billboard',
		width: 970,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(728, 90, 1280), {
		kind: 'leaderboard',
		width: 728,
		height: 90,
	});
	assert.deepEqual(matchIabSlot(300, 600, 1280), {
		kind: 'half-page',
		width: 300,
		height: 600,
	});
	assert.deepEqual(matchIabSlot(336, 280, 1280), {
		kind: 'large-rect',
		width: 336,
		height: 280,
	});
	assert.deepEqual(matchIabSlot(300, 250, 1280), {
		kind: 'medium-rect',
		width: 300,
		height: 250,
	});
	assert.deepEqual(matchIabSlot(160, 600, 1280), {
		kind: 'skyscraper',
		width: 160,
		height: 600,
	});
});
