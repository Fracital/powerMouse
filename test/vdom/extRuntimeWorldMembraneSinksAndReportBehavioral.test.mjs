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

	const consoleErrors = [];
	const page = {
		window: pageWin,
		natives: {
			callback: (fn) => fn,
			document: new FakeDocument(),
			console: {
				error: (...args) => {
					if (options.throwConsole) throw new Error('console broken');
					consoleErrors.push(args);
				},
			},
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
		localName: options.localName ?? (() => 'div'),
		snapshot: () => {},
		original: () => undefined,
	};

	return { page, FakeElement, FakeScript, FakeDOMException, consoleErrors };
}

test('membrane report unwraps page errors and invoke rethrows only inside synchronous non-listener page calls', async () => {
	const { createMembrane } = await loadMembrane();
	const { page, FakeElement, FakeDOMException, consoleErrors } = makeFakePage();
	const membrane = createMembrane(page, null);

	const reported = [];
	membrane.onError = (err) => {
		reported.push(err);
		throw new Error('onError boom');
	};

	const domErr = new FakeDOMException('blocked');
	const domErrView = membrane.toWorld(domErr);
	membrane.report(domErrView);
	assert.equal(reported.length, 1);
	assert.equal(reported[0], domErrView);
	assert.equal(consoleErrors.length, 1);
	assert.equal(consoleErrors[0][0], domErr);

	// Inside a synchronous call into the page (depth > 0), non-listener callback rethrows.
	const boom = new Error('sync boom');
	FakeElement.prototype.runNow = (fn) => fn();
	const elView = membrane.toWorld(new FakeElement());
	assert.throws(
		() =>
			elView.runNow(() => {
				throw boom;
			}),
		(err) => err.message === 'sync boom',
	);

	// For addEventListener, the listener's error is reported and swallowed even when invoked synchronously.
	FakeElement.prototype.addEventListener = (_type, listener) => {
		listener({ type: 'click' });
	};
	assert.doesNotThrow(() =>
		elView.addEventListener('click', () => {
			throw boom;
		}),
	);
	assert.equal(reported.length, 2);
});

test('membrane propertySink and attributeSink wrap markup, script, and scriptURL values and fall back when policy throws', async () => {
	const { createMembrane } = await loadMembrane();
	const names = new WeakMap();
	const { page, FakeElement, FakeScript } = makeFakePage({
		localName: (el) => names.get(el) ?? 'div',
	});
	const trusted = {
		createHTML: (s) => {
			if (s === 'bad') throw new Error('policy denied');
			return { html: s };
		},
		createScript: (s) => ({ script: s }),
		createScriptURL: (s) => ({ url: s }),
	};
	const membrane = createMembrane(page, trusted);

	const assigned = [];
	Object.defineProperty(FakeElement.prototype, 'innerHTML', {
		configurable: true,
		set(v) {
			assigned.push(['innerHTML', v]);
		},
	});
	Object.defineProperty(FakeScript.prototype, 'text', {
		configurable: true,
		set(v) {
			assigned.push(['script.text', v]);
		},
	});
	Object.defineProperty(FakeScript.prototype, 'src', {
		configurable: true,
		set(v) {
			assigned.push(['script.src', v]);
		},
	});
	FakeElement.prototype.setAttribute = function setAttribute(k, v) {
		assigned.push([`${names.get(this)}.${k}`, v]);
	};

	const script = new FakeScript();
	names.set(script, 'script');
	const iframe = new FakeElement();
	names.set(iframe, 'iframe');
	const embed = new FakeElement();
	names.set(embed, 'embed');

	const scriptView = membrane.toWorld(script);
	const iframeView = membrane.toWorld(iframe);
	const embedView = membrane.toWorld(embed);

	scriptView.innerHTML = '<b>ok</b>';
	scriptView.innerHTML = 'bad';
	scriptView.text = '1+1';
	scriptView.src = 'https://cdn.example/app.js';
	scriptView.setAttribute('onclick', 'doIt()');
	scriptView.setAttribute('src', 'https://cdn.example/a.js');
	iframeView.setAttribute('srcdoc', '<p>hi</p>');
	embedView.setAttribute('src', 'https://cdn.example/x.swf');

	assert.deepEqual(assigned, [
		['innerHTML', { html: '<b>ok</b>' }],
		['innerHTML', 'bad'],
		['script.text', { script: '1+1' }],
		['script.src', { url: 'https://cdn.example/app.js' }],
		['script.onclick', { script: 'doIt()' }],
		['script.src', { url: 'https://cdn.example/a.js' }],
		['iframe.srcdoc', { html: '<p>hi</p>' }],
		['embed.src', { url: 'https://cdn.example/x.swf' }],
	]);
});
