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
		runInWorld: (code) => vm.runInContext(code, worldCtx),
	};
}

function makeFakePage() {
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

	return { page, FakeElement, FakeStorage };
}

test('membrane copyIn preserves null prototypes, skips non-enumerable keys, and handles cycles', async () => {
	const { createMembrane } = await loadMembrane();
	const { page } = makeFakePage();
	const membrane = createMembrane(page, null);

	const nullObj = Object.create(null);
	nullObj.visible = 'yes';
	Object.defineProperty(nullObj, 'hidden', {
		value: 'no',
		enumerable: false,
	});
	nullObj.self = nullObj;

	const copy = membrane.toWorld(nullObj);
	assert.equal(Object.getPrototypeOf(copy), null);
	assert.equal(copy.visible, 'yes');
	assert.equal('hidden' in copy, false);
	assert.equal(copy.self, copy);

	const cyclicArr = [1];
	cyclicArr.push(cyclicArr);
	const arrCopy = membrane.toWorld(cyclicArr);
	assert.notEqual(arrCopy, cyclicArr);
	assert.equal(arrCopy[0], 1);
	assert.equal(arrCopy[1], arrCopy);
});

test('membrane wraps page Promises and translates page Errors across realms', async () => {
	const { createMembrane, runInWorld } = await loadMembrane();
	const { page } = makeFakePage();
	const membrane = createMembrane(page, null);

	const worldPromiseCtor = runInWorld('Promise');
	const worldErrorCtor = runInWorld('Error');
	const worldTypeErrorCtor = runInWorld('TypeError');

	const pOk = Promise.resolve({ count: 3 });
	const wOk1 = membrane.toWorld(pOk);
	const wOk2 = membrane.toWorld(pOk);
	assert.equal(wOk1, wOk2);
	assert.equal(wOk1 instanceof worldPromiseCtor, true);
	const resolved = await wOk1;
	assert.equal(Object.getPrototypeOf(resolved), runInWorld('Object.prototype'));
	assert.equal(resolved.count, 3);

	const pFail = Promise.reject(new TypeError('bad arg'));
	const wFail = membrane.toWorld(pFail);
	await assert.rejects(
		wFail,
		(err) =>
			err instanceof worldTypeErrorCtor &&
			err.name === 'TypeError' &&
			err.message === 'bad arg',
	);

	// Unknown error subclass falls back to WorldError while preserving message/stack.
	class CustomWeirdError extends Error {
		constructor(msg) {
			super(msg);
			this.name = 'CustomWeirdError';
		}
	}
	const wCustom = membrane.toWorld(new CustomWeirdError('odd'));
	assert.equal(wCustom instanceof worldErrorCtor, true);
	assert.equal(wCustom.message, 'odd');
	assert.equal(typeof wCustom.stack, 'string');

	// Throwing name/message getters still yield a safe WorldError.
	const hostileErr = Object.create(Error.prototype);
	Object.defineProperty(hostileErr, 'name', {
		get() {
			throw new Error('denied');
		},
	});
	const wHostile = membrane.toWorld(hostileErr);
	assert.equal(wHostile instanceof worldErrorCtor, true);
	assert.equal(wHostile.name, 'Error');
});

test('membrane has/deleteProperty/defineProperty separate platform and named objects', async () => {
	const { createMembrane } = await loadMembrane();
	const { page, FakeElement, FakeStorage } = makeFakePage();
	const membrane = createMembrane(page, null);

	FakeElement.prototype.tagHint = 'DIV';
	const el = new FakeElement();
	el.pageOnly = 'secret';
	const elView = membrane.toWorld(el);
	assert.equal('tagHint' in elView, true);
	assert.equal('pageOnly' in elView, false);
	assert.equal(delete elView.pageOnly, true);
	assert.equal(el.pageOnly, 'secret');

	const storage = new FakeStorage();
	storage.theme = 'dark';
	const storageView = membrane.toWorld(storage);
	assert.equal('theme' in storageView, true);
	Object.defineProperty(storageView, 'lang', {
		value: 'en',
		writable: true,
		enumerable: true,
		configurable: true,
	});
	assert.equal(storage.lang, 'en');
	assert.equal(delete storageView.theme, true);
	assert.equal('theme' in storage, false);
});
