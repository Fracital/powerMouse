import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

async function loadMembrane() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				import { createMembrane } from './src/extensions/runtime/world/membrane.ts';
				globalThis.__createMembrane = createMembrane;
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'iife',
		platform: 'browser',
		write: false,
	});
	const worldCtx = vm.createContext({});
	vm.runInContext(result.outputFiles[0].text, worldCtx);
	return {
		createMembrane: worldCtx.__createMembrane,
		runInWorld: (code, extra = {}) => {
			Object.assign(worldCtx, extra);
			return vm.runInContext(code, worldCtx);
		},
	};
}

function makeFakePage(options = {}) {
	class FakeNode {}
	class FakeElement extends FakeNode {}
	class FakeDocument extends FakeNode {}
	class FakeWindow {}
	class FakeStorage {}
	class FakeDOMStringMap {}
	class FakeCSSStyleDeclaration {}
	class FakeOptions {}
	class FakeSelect extends FakeElement {}
	class FakeForm extends FakeElement {}
	class FakeScript extends FakeElement {}
	class FakeRange {}
	class FakeDOMParser {}
	class FakeDOMException extends Error {}

	const pageWin = new FakeWindow();
	pageWin.window = pageWin;

	const page = {
		window: pageWin,
		natives: {
			callback: (fn) => fn,
			document: new FakeDocument(),
			structuredClone: options.structuredClone ?? structuredClone,
		},
		access: () => undefined,
		object: () => ({}),
		array: () => [],
		promise: (exec) => new Promise(exec),
		protos: {
			Object: Object.prototype,
			Function: Function.prototype,
			Node: FakeNode.prototype,
			Element: FakeElement.prototype,
			Document: FakeDocument.prototype,
			Window: FakeWindow.prototype,
			Storage: FakeStorage.prototype,
			DOMStringMap: FakeDOMStringMap.prototype,
			CSSStyleDeclaration: FakeCSSStyleDeclaration.prototype,
			HTMLOptionsCollection: FakeOptions.prototype,
			HTMLSelectElement: FakeSelect.prototype,
			HTMLFormElement: FakeForm.prototype,
			HTMLScriptElement: FakeScript.prototype,
			Range: FakeRange.prototype,
			DOMParser: FakeDOMParser.prototype,
			Promise: Promise.prototype,
			Error: Error.prototype,
			DOMException: FakeDOMException.prototype,
		},
		then: Promise.prototype.then,
		reflect: Reflect,
		localName: () => 'div',
		snapshot: () => {},
		original: () => undefined,
	};

	return { page, FakeElement, pageWin };
}

test('membrane toPage maps globals/views, copies cyclic objects/arrays, and round-trips via toWorld', async () => {
	const { createMembrane, runInWorld } = await loadMembrane();
	const { page, FakeElement, pageWin } = makeFakePage();
	const membrane = createMembrane(page, null);
	const worldGlobal = runInWorld('({ isWorldGlobal: true })');
	membrane.useGlobal(worldGlobal);

	assert.equal(membrane.toPage(worldGlobal), pageWin);
	const el = new FakeElement();
	assert.equal(membrane.toPage(membrane.toWorld(el)), el);

	const worldObj = runInWorld(
		`
		const o = { a: 1, win: __wg };
		Object.defineProperty(o, 'hidden', { value: 99, enumerable: false });
		o.self = o;
		o.arr = [10];
		o.arr.push(o.arr);
		o;
	`,
		{ __wg: worldGlobal },
	);
	const pageCopy = membrane.toPage(worldObj);
	assert.equal(Object.getPrototypeOf(pageCopy), Object.prototype);
	assert.equal(pageCopy.a, 1);
	assert.equal(pageCopy.win, pageWin);
	assert.equal('hidden' in pageCopy, false);
	assert.equal(pageCopy.self, pageCopy);
	assert.equal(pageCopy.arr[0], 10);
	assert.equal(pageCopy.arr[1], pageCopy.arr);
	assert.equal(membrane.toWorld(pageCopy), worldObj);
});

test('membrane toPage binds prototype listener methods, wraps world Promises, clones exotic objects, and caches callbacks', async () => {
	const cloneCalls = [];
	const { createMembrane, runInWorld } = await loadMembrane();
	const { page } = makeFakePage({
		structuredClone: (value) => {
			cloneCalls.push(value);
			if (value && value.__throwClone) throw new Error('uncloneable');
			return structuredClone(value);
		},
	});
	const membrane = createMembrane(page, null);

	// Listener-like object whose handleEvent lives on a class prototype.
	const worldListener = runInWorld(`
		class MyListener {
			constructor(tag) { this.tag = tag; }
			handleEvent(ev) { return this.tag + ':' + ev.type; }
		}
		new MyListener('L');
	`);
	const pageListener = membrane.toPage(worldListener);
	assert.equal(typeof pageListener.handleEvent, 'function');
	assert.equal(pageListener.handleEvent({ type: 'click' }), 'L:click');

	// World Promise wrapped into a page Promise, cached and round-tripped.
	const wPromise = runInWorld('Promise.resolve({ ok: true })');
	const pPromise1 = membrane.toPage(wPromise);
	const pPromise2 = membrane.toPage(wPromise);
	assert.equal(pPromise1, pPromise2);
	assert.equal(pPromise1 instanceof Promise, true);
	assert.deepEqual(await pPromise1, { ok: true });
	assert.equal(membrane.toWorld(pPromise1), wPromise);

	// Non-plain world objects go through structuredClone; throwing clone returns undefined.
	const wDate = runInWorld('new Date("2026-01-01T00:00:00Z")');
	const clonedDate = membrane.toPage(wDate);
	assert.equal(cloneCalls.length, 1);
	assert.equal(clonedDate.toISOString(), '2026-01-01T00:00:00.000Z');

	const wBad = runInWorld('class Bad { __throwClone = true } new Bad()');
	assert.equal(membrane.toPage(wBad), undefined);

	// callbackOf caches separately for listener=false vs listener=true and maps back via toWorld.
	const wFn = runInWorld('(x) => x * 2');
	const cbPlain1 = membrane.callbackOf(wFn, false);
	const cbPlain2 = membrane.callbackOf(wFn, false);
	const cbListener = membrane.callbackOf(wFn, true);
	assert.equal(cbPlain1, cbPlain2);
	assert.notEqual(cbPlain1, cbListener);
	assert.equal(membrane.toWorld(cbPlain1), wFn);
	assert.equal(cbPlain1(7), 14);
});
