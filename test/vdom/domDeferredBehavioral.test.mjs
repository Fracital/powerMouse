import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleDeferred() {
	const wrapped = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/deferred.ts';
				export { __setHeld, __setFactory, factoryCalls } from './src/inject/rewriter';
				export { ACTIVATION_FACTORY, PASSKEYS_FACTORY } from './src/version';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deferred-deps',
				setup(build) {
					build.onResolve({ filter: /^stomp:deferred-shared$/ }, () => ({
						path: 'stub-shared',
						namespace: 'stub-shared',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-shared' }, () => ({
						contents: `export default { tag: 'shared-obj' };`,
						loader: 'js',
					}));
					build.onResolve({ filter: /rewriter$/ }, () => ({
						path: 'stub-rewriter',
						namespace: 'stub-rewriter',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rewriter' }, () => ({
						contents: `
							let _held = false;
							let _factoryImpl = () => () => ({});
							export const factoryCalls = [];
							export function __setHeld(v) { _held = v; }
							export function __setFactory(fn) { _factoryImpl = fn; }
							export function deferredHeld() { return _held; }
							export function deferredFactory(which, name, ask) {
								factoryCalls.push({ which, name, ask });
								return _factoryImpl(which, name, ask);
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(wrapped.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('deferred evaluates group once, caches siblings, and throws when missing', async () => {
	const mod = await bundleDeferred();
	const partA = () => 'A';
	const partB = () => 'B';
	const seenShared = [];

	mod.__setFactory(() => (shared, name) => {
		seenShared.push({ shared, name });
		if (name === 'missing') return undefined;
		return { partA, partB };
	});

	assert.equal(mod.deferred('partA'), partA);
	assert.equal(mod.deferred('partB'), partB);
	assert.equal(mod.factoryCalls.length, 1);
	assert.deepEqual(mod.factoryCalls[0], {
		which: undefined,
		name: 'partA',
		ask: true,
	});
	assert.deepEqual(seenShared, [
		{ shared: { tag: 'shared-obj' }, name: 'partA' },
	]);

	assert.throws(
		() => mod.deferred('missing'),
		/the deferred parts have no missing/,
	);
});

test('heldPart respects deferredHeld and caches evaluated parts', async () => {
	const mod = await bundleDeferred();
	const impl = { ok: true };
	mod.__setFactory(() => () => ({ myPart: impl }));

	mod.__setHeld(false);
	assert.equal(mod.heldPart('myPart'), undefined);
	assert.equal(mod.factoryCalls.length, 0);

	mod.__setHeld(true);
	assert.equal(mod.heldPart('myPart'), impl);
	assert.equal(mod.factoryCalls.length, 1);

	mod.__setHeld(false);
	assert.equal(mod.heldPart('myPart'), impl);
	assert.equal(mod.factoryCalls.length, 1);
});

test('partAtHand calls deferred with ask=false and caches outOfReach on failure', async () => {
	const mod = await bundleDeferred();
	mod.__setHeld(false);
	mod.__setFactory(() => {
		throw new Error('no top');
	});

	assert.equal(mod.partAtHand('one'), undefined);
	assert.equal(mod.partAtHand('two'), undefined);
	assert.equal(mod.factoryCalls.length, 1);
	assert.deepEqual(mod.factoryCalls[0], {
		which: undefined,
		name: 'one',
		ask: false,
	});
});

test('passkeysPart and activationPart invoke their factory constants once and cache', async () => {
	const mod = await bundleDeferred();
	const pk = { kind: 'passkeys' };
	const act = { kind: 'activation' };

	mod.__setFactory((which) => (shared) => {
		assert.deepEqual(shared, { tag: 'shared-obj' });
		if (which === mod.PASSKEYS_FACTORY) return pk;
		if (which === mod.ACTIVATION_FACTORY) return act;
		throw new Error('unexpected factory: ' + which);
	});

	assert.equal(mod.passkeysPart(), pk);
	assert.equal(mod.passkeysPart(), pk);
	assert.equal(mod.activationPart(), act);
	assert.equal(mod.activationPart(), act);
	assert.equal(mod.factoryCalls.length, 2);
});
