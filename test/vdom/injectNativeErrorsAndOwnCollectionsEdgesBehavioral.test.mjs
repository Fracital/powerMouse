import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/nativeErrors.ts captures stacks, skip counts, and failsToParse bases', async () => {
	const { withStack, skippedFrames, failsToParse } = await bundleAndImport(
		path.join(ROOT, 'src/inject/nativeErrors.ts'),
	);

	const e0 = withStack(new DOMException('plain', 'SyntaxError'));
	assert.equal(typeof e0.stack, 'string');
	assert.equal(skippedFrames.get(e0), undefined);

	const e1 = withStack(new DOMException('skip', 'SecurityError'), 2);
	assert.equal(typeof e1.stack, 'string');
	assert.equal(skippedFrames.get(e1), 2);

	const domClient = {
		isDOM: true,
		baseHref: 'https://page.example/dir/',
		baseURI: { href: 'https://proxy.example/stomp/id/' },
	};
	assert.equal(failsToParse(domClient, 'sub.js'), false);
	assert.equal(failsToParse(domClient, 'http://[::1'), true);

	const workerClient = {
		isDOM: false,
		baseHref: 'not-a-base',
		global: { location: { href: 'https://worker.example/app/' } },
	};
	assert.equal(failsToParse(workerClient, 'chunk.js'), false);
	assert.equal(failsToParse(workerClient, 'http://[::1'), true);
});

test('src/inject/ownCollections.ts ignores tampered WeakMap/WeakSet/Map/Set prototype methods', async () => {
	const { OwnWeakMap, OwnWeakSet, LazyWeakMap, LazyWeakSet, LazyMap, LazySet } =
		await bundleAndImport(path.join(ROOT, 'src/inject/ownCollections.ts'));

	const origWmGet = WeakMap.prototype.get;
	const origWsHas = WeakSet.prototype.has;
	const origMapGet = Map.prototype.get;
	const origSetHas = Set.prototype.has;

	WeakMap.prototype.get = () => 'spoofed';
	WeakSet.prototype.has = () => true;
	Map.prototype.get = () => 'spoofed';
	Set.prototype.has = () => true;
	try {
		const k = {};
		const other = {};

		const owm = new OwnWeakMap();
		owm.set(k, 'real');
		assert.equal(owm.get(k), 'real');
		assert.equal(owm.get(other), undefined);

		const ows = new OwnWeakSet();
		ows.add(k);
		assert.equal(ows.has(k), true);
		assert.equal(ows.has(other), false);

		const lwm = new LazyWeakMap();
		assert.equal(lwm.get(k), undefined);
		assert.equal(lwm.has(k), false);
		lwm.set(k, 123);
		assert.equal(lwm.get(k), 123);
		assert.equal(lwm.delete(k), true);
		assert.equal(lwm.get(k), undefined);

		const lws = new LazyWeakSet();
		assert.equal(lws.has(k), false);
		lws.add(k);
		assert.equal(lws.has(k), true);
		assert.equal(lws.delete(k), true);
		assert.equal(lws.has(k), false);

		const lm = new LazyMap();
		assert.equal(lm.size, 0);
		assert.equal(lm.get('a'), undefined);
		lm.set('a', 1);
		assert.equal(lm.size, 1);
		assert.equal(lm.get('a'), 1);
		assert.equal(lm.get('b'), undefined);
		assert.deepEqual([...lm.entries()], [['a', 1]]);
		lm.clear();
		assert.equal(lm.size, 0);

		const ls = new LazySet();
		assert.equal(ls.size, 0);
		assert.equal(ls.has('x'), false);
		ls.add('x');
		assert.equal(ls.size, 1);
		assert.equal(ls.has('x'), true);
		assert.equal(ls.has('y'), false);
		assert.deepEqual([...ls.values()], ['x']);
		ls.clear();
		assert.equal(ls.size, 0);
	} finally {
		WeakMap.prototype.get = origWmGet;
		WeakSet.prototype.has = origWsHas;
		Map.prototype.get = origMapGet;
		Set.prototype.has = origSetHas;
	}
});
