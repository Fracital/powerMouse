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
	return { createMembrane: worldCtx.__createMembrane };
}

function makeFakePage(localNameFn = () => 'div') {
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

	const consoleErrors = [];
	const page = {
		window: pageWin,
		natives: {
			callback: (fn) => fn,
			document: new FakeDocument(),
			console: { error: (...args) => consoleErrors.push(args) },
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
		localName: localNameFn,
		snapshot: () => {},
		original: () => undefined,
	};

	return {
		page,
		FakeElement,
		FakeDocument,
		FakeDOMParser,
		FakeRange,
		consoleErrors,
	};
}

test('membrane wraps detached innerHTML/onclick setters, receiver-gated method sinks, and setAttributeNS', async () => {
	const { createMembrane } = await loadMembrane();
	const names = new WeakMap();
	const { page, FakeElement, FakeDocument, FakeDOMParser, FakeRange } =
		makeFakePage((el) => names.get(el) ?? 'div');

	const trusted = {
		createHTML: (s) => ({ html: s }),
		createScript: (s) => ({ script: s }),
		createScriptURL: (s) => ({ url: s }),
	};
	const membrane = createMembrane(page, trusted);
	const reported = [];
	membrane.onError = (e) => reported.push(e);

	const calls = [];
	Object.defineProperty(FakeElement.prototype, 'innerHTML', {
		configurable: true,
		set(v) {
			calls.push(['innerHTML', v]);
		},
	});
	Object.defineProperty(FakeElement.prototype, 'onclick', {
		configurable: true,
		set(v) {
			calls.push(['onclick', typeof v]);
			v({ type: 'click' });
		},
	});
	FakeElement.prototype.setAttribute = function setAttribute(k, v) {
		calls.push(['setAttribute', k, v]);
	};
	FakeElement.prototype.setAttributeNS = function setAttributeNS(ns, name, v) {
		calls.push(['setAttributeNS', ns, name, v]);
	};
	FakeDocument.prototype.write = (...args) => calls.push(['doc.write', args]);
	FakeElement.prototype.write = (...args) => calls.push(['el.write', args]);
	FakeDOMParser.prototype.parseFromString = (...args) =>
		calls.push(['parseFromString', args]);
	FakeRange.prototype.createContextualFragment = (...args) =>
		calls.push(['createContextualFragment', args]);

	const elProtoView = membrane.toWorld(FakeElement.prototype);
	const el = new FakeElement();
	names.set(el, 'iframe');
	const elView = membrane.toWorld(el);

	const htmlSet = Object.getOwnPropertyDescriptor(elProtoView, 'innerHTML').set;
	htmlSet.call(elView, '<i>hi</i>');
	htmlSet.apply(elView, ['<b>applied</b>']);
	htmlSet.bind(elView)('<u>bound</u>');
	htmlSet.bind(elView, '<s>prefilled</s>')();
	Reflect.apply(htmlSet, elView, ['<em>reflect</em>']);

	const clickSet = Object.getOwnPropertyDescriptor(elProtoView, 'onclick').set;
	clickSet.call(elView, () => {
		throw new Error('handler boom');
	});
	clickSet.apply(elView, [
		() => {
			throw new Error('handler apply boom');
		},
	]);
	clickSet.bind(elView)(() => {
		throw new Error('handler bind boom');
	});
	clickSet.bind(elView, () => {
		throw new Error('handler bind prefill boom');
	})();
	Reflect.apply(clickSet, elView, [
		() => {
			throw new Error('handler reflect boom');
		},
	]);
	assert.equal(reported.length, 5);

	elView.setAttributeNS(null, 'srcdoc', '<b>frame</b>');
	elView.setAttribute.call(elView, 'srcdoc', '<b>call</b>');
	elView.setAttribute.apply(elView, ['srcdoc', '<b>apply</b>']);
	const docView = membrane.toWorld(new FakeDocument());
	docView.write('<p>1</p>', '<p>2</p>');
	docView.write.call(docView, '<p>wcall</p>');
	elView.write('<p>raw</p>');
	membrane.toWorld(new FakeDOMParser()).parseFromString('<x/>', 'text/html');
	membrane.toWorld(new FakeRange()).createContextualFragment('<span>s</span>');

	assert.deepEqual(calls, [
		['innerHTML', { html: '<i>hi</i>' }],
		['innerHTML', { html: '<b>applied</b>' }],
		['innerHTML', { html: '<u>bound</u>' }],
		['innerHTML', { html: '<s>prefilled</s>' }],
		['innerHTML', { html: '<em>reflect</em>' }],
		['onclick', 'function'],
		['onclick', 'function'],
		['onclick', 'function'],
		['onclick', 'function'],
		['onclick', 'function'],
		['setAttributeNS', null, 'srcdoc', { html: '<b>frame</b>' }],
		['setAttribute', 'srcdoc', { html: '<b>call</b>' }],
		['setAttribute', 'srcdoc', { html: '<b>apply</b>' }],
		['doc.write', [{ html: '<p>1</p>' }, { html: '<p>2</p>' }]],
		['doc.write', [{ html: '<p>wcall</p>' }]],
		['el.write', ['<p>raw</p>']],
		['parseFromString', [{ html: '<x/>' }, 'text/html']],
		['createContextualFragment', [{ html: '<span>s</span>' }]],
	]);
});

test('membrane listenerInto caches EventListener objects, binds owner, and swallows errors', async () => {
	const { createMembrane } = await loadMembrane();
	const { page, FakeElement } = makeFakePage();
	const membrane = createMembrane(page, null);
	const reported = [];
	membrane.onError = (e) => reported.push(e);

	const registered = [];
	FakeElement.prototype.addEventListener = (_type, listener) => {
		registered.push(listener);
	};
	FakeElement.prototype.removeEventListener = (_type, listener) => {
		registered.push(listener);
	};

	const elView = membrane.toWorld(new FakeElement());
	const seen = [];
	const listenerObj = {
		tag: 'obj',
		handleEvent(ev) {
			seen.push(`${this.tag}:${ev.type}`);
			if (ev.boom) throw new Error('listener obj boom');
		},
	};
	elView.addEventListener('test', listenerObj);
	elView.removeEventListener('test', listenerObj);
	assert.equal(registered[0], registered[1]);
	assert.doesNotThrow(() => registered[0]({ type: 'test', boom: true }));
	assert.deepEqual(seen, ['obj:test']);
	assert.equal(reported.length, 1);

	const badObj = { handleEvent: 'not-a-function' };
	elView.addEventListener('test', badObj);
	assert.equal(registered[2]({ type: 'test' }), undefined);
});
