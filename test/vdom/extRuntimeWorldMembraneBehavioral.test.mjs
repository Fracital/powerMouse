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
	// Run the membrane in a separate VM realm so its Object/Function/Error
	// prototypes are distinct from the host "page" realm, as in an iframe.
	const worldCtx = vm.createContext({});
	vm.runInContext(result.outputFiles[0].text, worldCtx);
	return {
		createMembrane: worldCtx.__createMembrane,
		worldObjectProto: vm.runInContext('Object.prototype', worldCtx),
		worldFunctionProto: vm.runInContext('Function.prototype', worldCtx),
		worldErrorProto: vm.runInContext('Error.prototype', worldCtx),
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

	return { page, FakeNode, FakeElement, pageWin };
}

test('createMembrane maps globals/roots, caches node views, isolates expandos, and clones plain data', async () => {
	const {
		createMembrane,
		worldObjectProto,
		worldFunctionProto,
		worldErrorProto,
	} = await loadMembrane();
	const { page, FakeElement, pageWin } = makeFakePage();
	const membrane = createMembrane(page, null);
	const worldGlobal = { world: true };
	membrane.useGlobal(worldGlobal);

	assert.equal(membrane.toWorld(pageWin), worldGlobal);
	assert.equal(membrane.toWorld(123), 123);
	assert.equal(membrane.toWorld('abc'), 'abc');
	assert.equal(membrane.toWorld(null), null);
	assert.equal(membrane.toWorld(page.protos.Object), worldObjectProto);
	assert.equal(membrane.toWorld(page.protos.Function), worldFunctionProto);
	assert.equal(membrane.toWorld(page.protos.Error), worldErrorProto);

	// Node views are cached and isolate expandos from the page.
	const el = new FakeElement();
	el.pageSecret = 'hidden';
	const view1 = membrane.toWorld(el);
	const view2 = membrane.toWorld(el);
	assert.equal(view1, view2);
	assert.equal(membrane.toPage(view1), el);
	assert.equal(view1.pageSecret, undefined);
	view1.worldOnly = 'mine';
	assert.equal(view1.worldOnly, 'mine');
	assert.equal(el.worldOnly, undefined);

	// Plain object/array values are cloned into the world realm.
	const data = { a: 1, nested: [1, 2] };
	const worldCopy = membrane.toWorld(data);
	assert.notEqual(worldCopy, data);
	assert.equal(Object.getPrototypeOf(worldCopy), worldObjectProto);
	assert.equal(worldCopy.a, 1);
	assert.equal(worldCopy.nested.length, 2);
	worldCopy.nested.push(3);
	assert.deepEqual(data.nested, [1, 2]);
});

test('createMembrane listenerOf reports errors without throwing and wraps HTML sink args with trusted policy', async () => {
	const { createMembrane } = await loadMembrane();
	const { page, FakeElement } = makeFakePage();
	const trustedCalls = [];
	const trusted = {
		createHTML: (s) => {
			trustedCalls.push(['html', s]);
			return { __trustedHTML: s };
		},
		createScript: (s) => {
			trustedCalls.push(['script', s]);
			return { __trustedScript: s };
		},
		createScriptURL: (s) => {
			trustedCalls.push(['url', s]);
			return { __trustedURL: s };
		},
	};
	const membrane = createMembrane(page, trusted);
	const reported = [];
	membrane.onError = (err) => reported.push(err);

	const boom = new Error('listener boom');
	const listener = membrane.listenerOf(() => {
		throw boom;
	});
	assert.equal(listener(), undefined);
	assert.equal(reported.length, 1);
	assert.equal(reported[0], boom);

	const cb = membrane.callbackOf(() => {
		throw boom;
	});
	// Outside a synchronous page-originated call (depth === 0), errors are
	// reported instead of crossing back into the page realm.
	assert.equal(cb(), undefined);
	assert.equal(reported.length, 2);

	// HTML sink method on prototype has its markup argument passed through trusted.createHTML.
	const el = new FakeElement();
	let receivedArgs;
	FakeElement.prototype.insertAdjacentHTML = (...args) => {
		receivedArgs = args;
	};
	const view = membrane.toWorld(el);
	view.insertAdjacentHTML('beforeend', '<b>hi</b>');
	assert.deepEqual(trustedCalls, [['html', '<b>hi</b>']]);
	assert.deepEqual(receivedArgs, ['beforeend', { __trustedHTML: '<b>hi</b>' }]);
});
