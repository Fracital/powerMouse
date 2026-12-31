import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorlds(worldSourceCode = '') {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { makeWorld, pageSide } from './src/extensions/runtime/worlds.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { WORLD_FACTORY } from './src/extensions/types.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		plugins: [
			{
				name: 'world-source-stub',
				setup(build) {
					build.onResolve({ filter: /^extensions-world:source$/ }, () => ({
						path: 'extensions-world:source',
						namespace: 'world-source',
					}));
					build.onLoad({ filter: /.*/, namespace: 'world-source' }, () => ({
						contents: `export default ${JSON.stringify(worldSourceCode)};`,
						loader: 'js',
					}));
				},
			},
		],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function makeDomFixture({ contentWin, docEl = { tag: 'html' } }) {
	const ops = [];
	const errors = [];
	const doc = { tag: 'doc' };
	const natives = {
		Reflect,
		apply: Reflect.apply,
		Error,
		document: doc,
		console: { error: (...args) => errors.push(args) },
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		defineProperty: Object.defineProperty,
		documentElement: (d) => {
			ops.push(['documentElement', d]);
			return docEl;
		},
		createElement: function (tag) {
			const el = { tag };
			ops.push(['createElement', tag]);
			return el;
		},
		attachShadow: function (opts) {
			ops.push(['attachShadow', this.tag, opts.mode]);
			return { tag: 'shadow' };
		},
		appendChild: function (child) {
			ops.push(['appendChild', this.tag, child.tag]);
			return child;
		},
		removeChild: function (child) {
			ops.push(['removeChild', this.tag, child.tag]);
			return child;
		},
		contentWindow: (frame) => {
			ops.push(['contentWindow', frame.tag]);
			return contentWin;
		},
	};
	return { doc, ops, errors, natives };
}

test('makeWorld uses hidden wrapper, deletes WORLD_FACTORY, handles null contentWindow, and distinguishes EvalError', async () => {
	const { makeWorld, useNatives, WORLD_FACTORY } =
		await loadWorlds('/*world-bundle*/');

	// Happy path with hidden wrapper.
	const seenEval = [];
	let factoryArgs = null;
	const worldResult = { kind: 'world' };
	const realm = {
		eval(code) {
			seenEval.push(code);
			realm[WORLD_FACTORY] = (page, config) => {
				factoryArgs = [page, config];
				return worldResult;
			};
		},
	};
	const f1 = makeDomFixture({ contentWin: realm });
	useNatives(f1.natives);
	let hiddenCalls = 0;
	const pageObj = { tag: 'page' };
	const cfgObj = {
		ext: '{}',
		channel: 'c',
		url: 'https://a.test/',
		token: 't',
	};
	const got1 = makeWorld(
		pageObj,
		cfgObj,
		(run) => {
			hiddenCalls++;
			return run();
		},
		f1.doc,
	);
	assert.equal(got1, worldResult);
	assert.equal(hiddenCalls, 1);
	assert.deepEqual(seenEval, ['/*world-bundle*/']);
	assert.deepEqual(factoryArgs, [pageObj, cfgObj]);
	assert.equal(WORLD_FACTORY in realm, false);
	assert.equal(
		f1.ops.some(
			(op) => op[0] === 'attachShadow' && op[1] === 'div' && op[2] === 'closed',
		),
		true,
	);
	assert.equal(
		f1.ops.some(
			(op) => op[0] === 'removeChild' && op[1] === 'html' && op[2] === 'div',
		),
		true,
	);

	// Null contentWindow returns null and still removes host; docEl null falls back to doc.
	const f2 = makeDomFixture({ contentWin: null, docEl: null });
	useNatives(f2.natives);
	assert.equal(makeWorld(pageObj, cfgObj, null, f2.doc), null);
	assert.equal(
		f2.ops.some(
			(op) => op[0] === 'appendChild' && op[1] === 'doc' && op[2] === 'div',
		),
		true,
	);
	assert.equal(
		f2.ops.some(
			(op) => op[0] === 'removeChild' && op[1] === 'doc' && op[2] === 'div',
		),
		true,
	);

	// EvalError is swallowed without console.error.
	const evalErr = new Error('blocked');
	evalErr.name = 'EvalError';
	const f3 = makeDomFixture({
		contentWin: {
			eval() {
				throw evalErr;
			},
		},
	});
	useNatives(f3.natives);
	assert.equal(makeWorld(pageObj, cfgObj, null, f3.doc), null);
	assert.equal(f3.errors.length, 0);

	// Non-EvalError logs through console.error and returns null.
	const boom = new TypeError('unexpected');
	const f4 = makeDomFixture({
		contentWin: {
			eval() {
				throw boom;
			},
		},
	});
	useNatives(f4.natives);
	assert.equal(makeWorld(pageObj, cfgObj, null, f4.doc), null);
	assert.equal(f4.errors.length, 1);
	assert.equal(f4.errors[0][1], boom);
});

test('pageSide snapshot is idempotent, access validates Number.prototype hook, and reflect helpers preserve defaults', async () => {
	const { pageSide, useNatives } = await loadWorlds();
	useNatives({
		Reflect,
		Error,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		defineProperty: Object.defineProperty,
	});

	class Widget {
		method() {
			return 1;
		}
	}
	const fakeNumberProto = {};
	const fakeGlobal = {
		Object,
		Function,
		Error,
		Promise,
		Reflect,
		Number: { prototype: fakeNumberProto },
		Widget,
		value: 'before',
	};
	let accessKey = '';
	const ps = pageSide(fakeGlobal, { localName: () => 'div' }, () => accessKey);

	// Before snapshot(), original() returns undefined.
	assert.equal(ps.original(fakeGlobal), undefined);

	ps.snapshot();
	fakeGlobal.value = 'after';
	// Calling snapshot() again must not overwrite the first snapshot.
	ps.snapshot();
	assert.equal(ps.original(fakeGlobal)?.value?.value, 'before');
	assert.equal(typeof ps.original(Widget.prototype)?.method?.value, 'function');
	assert.equal(ps.original({}), undefined);

	// access() checks Number.prototype[name] has a function get2.
	assert.equal(ps.access(), undefined);
	accessKey = '__testAccess';
	fakeNumberProto[accessKey] = { notGet2: true };
	assert.equal(ps.access(), undefined);
	const api = { get2: (t, k) => t[k] };
	fakeNumberProto[accessKey] = api;
	assert.equal(ps.access(), api);

	// reflect.construct handles omitted and explicit newTarget.
	class Base {}
	class Sub extends Base {}
	assert.equal(ps.reflect.construct(Base, []) instanceof Base, true);
	assert.equal(ps.reflect.construct(Base, [], Sub) instanceof Sub, true);

	// reflect.get and reflect.set default receiver to target.
	const obj = { n: 1 };
	assert.equal(ps.reflect.get(obj, 'n'), 1);
	assert.equal(ps.reflect.set(obj, 'n', 2), true);
	assert.equal(obj.n, 2);
});
