import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('nativeErrors attaches stack/skip metadata and detects unparseable URLs', async () => {
	const { withStack, skippedFrames, failsToParse } = await load(
		'src/inject/nativeErrors.ts',
	);
	const err = withStack({ message: 'boom' }, 2);
	assert.equal(typeof err.stack, 'string');
	assert.equal(skippedFrames.get(err), 2);

	const client = {
		isDOM: true,
		baseHref: 'https://a.test/',
		baseURI: new URL('https://a.test/'),
	};
	assert.equal(failsToParse(client, '/relative'), false);
	assert.equal(failsToParse(client, 'http://['), true);
});

test('ownCollections survive prototype tampering and initialize lazily', async () => {
	const oc = await load('src/inject/ownCollections.ts');
	const key = {};
	const wm = new oc.OwnWeakMap();
	wm.set(key, 42);
	assert.equal(wm.has(key), true);
	assert.equal(wm.get(key), 42);
	assert.equal(wm.delete(key), true);

	const ws = new oc.OwnWeakSet();
	ws.add(key);
	assert.equal(ws.has(key), true);
	assert.equal(ws.delete(key), true);

	const lwm = new oc.LazyWeakMap();
	assert.equal(lwm.get(key), undefined);
	lwm.set(key, 'v');
	assert.equal(lwm.get(key), 'v');

	const lws = new oc.LazyWeakSet();
	assert.equal(lws.has(key), false);
	lws.add(key);
	assert.equal(lws.has(key), true);

	const lm = new oc.LazyMap();
	assert.equal(lm.size, 0);
	assert.deepEqual([...lm.keys()], []);
	lm.set('a', 1);
	assert.equal(lm.size, 1);
	const origGet = Map.prototype.get;
	Map.prototype.get = () => 999;
	try {
		assert.equal(lm.get('a'), 1);
	} finally {
		Map.prototype.get = origGet;
	}
	assert.deepEqual([...lm.entries()], [['a', 1]]);
	lm.clear();
	assert.equal(lm.size, 0);

	const ls = new oc.LazySet();
	assert.equal(ls.size, 0);
	ls.add('x');
	assert.equal(ls.has('x'), true);
	assert.deepEqual([...ls.values()], ['x']);
});

test('storageRedirect maps handle receivers and strips partition suffixes', async () => {
	const { storageRedirects, redirected, unsuffixed } = await load(
		'src/inject/storageRedirect.ts',
	);
	const handle = {};
	const real = {};
	storageRedirects.set(handle, [real, 'https://a.test']);
	assert.deepEqual(redirected(handle, 'k1'), [real, 'https://a.test']);
	assert.deepEqual(redirected(real, 'k1'), [real, 'k1']);

	assert.equal(unsuffixed('db@p1', 'p1', 'https://a.test'), 'db');
	assert.equal(unsuffixed('db@https://a.test', 'p1', 'https://a.test'), 'db');
	assert.equal(unsuffixed('db@other', 'p1', 'https://a.test'), 'db@other');
});

test('viewTransitionCall skips hazardous frame transitions and wraps update callbacks', async () => {
	const { viewTransitionCall } = await load(
		'src/inject/dom/viewTransitions.ts',
	);
	const skipped = [];
	const rootEl = { name: 'html' };
	const bodyEl = { name: 'body' };
	let vtName = 'root';
	let rootOverflow = 'scroll';
	let inFrame = true;

	const call = viewTransitionCall({
		defaultViewGet: () => ({}),
		documentElementGet: () => rootEl,
		bodyGet: () => bodyEl,
		getComputedStyle: () => ({}),
		getPropertyValue: (prop) => {
			if (prop === 'view-transition-name') return vtName;
			return rootOverflow;
		},
		NativePromise: Promise,
		promiseResolve: Promise.resolve,
		promiseThen: Promise.prototype.then,
		inFrame: () => inFrame,
		skip: (t) => skipped.push(t),
	});

	const t1 = { id: 1 };
	let updated = false;
	const ret = call(
		(fn) => {
			fn();
			return t1;
		},
		{},
		[
			() => {
				updated = true;
			},
		],
	);
	assert.equal(ret, t1);
	assert.equal(updated, true);
	await new Promise((r) => setTimeout(r, 0));
	assert.ok(skipped.length >= 1);

	skipped.length = 0;
	vtName = 'none';
	call(() => ({ id: 2 }), {}, [() => {}]);
	assert.equal(skipped.length, 0);

	vtName = 'root';
	rootOverflow = 'visible';
	inFrame = false;
	call(() => ({ id: 3 }), {}, [() => {}]);
	assert.equal(skipped.length, 0);
});
