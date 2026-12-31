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
	class FakeElement extends FakeNode {
		get readonlyProp() {
			return 'fixed';
		}
		get explodingProp() {
			throw new RangeError('boom');
		}
	}
	FakeElement.prototype.protoMethod = () => 'proto-value';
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

	const accessCalls = [];
	const page = {
		window: pageWin,
		natives: {
			callback: (fn) => fn,
			document: new FakeDocument(),
		},
		access: options.access
			? () => ({
					get2(target, key) {
						accessCalls.push(['get2', target, key]);
						return options.access.get2(target, key);
					},
					set2(target, key, operate, value) {
						accessCalls.push(['set2', target, key, value]);
						return options.access.set2(target, key, operate, value);
					},
				})
			: () => undefined,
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
		original: options.original ?? (() => undefined),
	};

	return { page, FakeElement, FakeDocument, FakeWindow, pageWin, accessCalls };
}

test('membrane traps hide page expandos, cache non-configurable descriptors, and block proto/extensibility changes', async () => {
	const { createMembrane } = await loadMembrane();
	const originals = new WeakMap();
	const { page, FakeElement } = makeFakePage({
		original: (obj) => originals.get(obj),
	});
	const el = new FakeElement();
	el.hiddenExpando = 'page-only';
	const kept = {
		id: {
			value: 'kept-id',
			writable: false,
			enumerable: true,
			configurable: false,
		},
	};
	originals.set(el, kept);

	const membrane = createMembrane(page, null);
	const view = membrane.toWorld(el);
	view.worldExpando = 'world-only';

	assert.equal(
		Object.getOwnPropertyDescriptor(view, 'hiddenExpando'),
		undefined,
	);
	const desc1 = Object.getOwnPropertyDescriptor(view, 'id');
	const desc2 = Object.getOwnPropertyDescriptor(view, 'id');
	assert.equal(desc1.value, 'kept-id');
	assert.equal(desc1.configurable, false);
	assert.equal(desc2.value, 'kept-id');

	const keys = Reflect.ownKeys(view);
	assert.ok(keys.includes('worldExpando'));
	assert.ok(keys.includes('id'));
	assert.ok(!keys.includes('hiddenExpando'));

	assert.equal(Reflect.setPrototypeOf(view, null), false);
	assert.equal(Reflect.preventExtensions(view), false);
	assert.equal(Reflect.isExtensible(view), true);

	// Assigning over a prototype method shadows it in the world without mutating the page prototype.
	view.protoMethod = () => 'world-override';
	assert.equal(view.protoMethod(), 'world-override');
	assert.equal(FakeElement.prototype.protoMethod(), 'proto-value');

	// Assigning to a getter-only accessor returns false.
	assert.equal(Reflect.set(view, 'readonlyProp', 'nope'), false);
});

test('membrane delegates window/document location and top, falls back on getter TypeError, and preserves subclass prototypes', async () => {
	const { createMembrane, runInWorld } = await loadMembrane();
	const { page, FakeElement, FakeDocument, FakeWindow, accessCalls } =
		makeFakePage({
			access: {
				get2(_target, key) {
					return key === 'location' ? 'https://real.example/' : 'top-ref';
				},
				set2(target, key, operate, value) {
					return operate(target, key, value);
				},
			},
		});
	const otherWin = new FakeWindow();
	otherWin.window = otherWin;
	const doc = new FakeDocument();
	const el = new FakeElement();
	const membrane = createMembrane(page, null);

	const winView = membrane.toWorld(otherWin);
	const docView = membrane.toWorld(doc);
	assert.equal(winView.location, 'https://real.example/');
	assert.equal(winView.top, 'top-ref');
	assert.equal(docView.location, 'https://real.example/');
	assert.equal(Reflect.set(docView, 'location', 'https://next.example/'), true);
	assert.equal(doc.location, 'https://next.example/');
	assert.deepEqual(
		accessCalls.map((c) => [c[0], c[2]]),
		[
			['get2', 'location'],
			['get2', 'top'],
			['get2', 'location'],
			['set2', 'location'],
		],
	);

	// membrane.read invokes getters in the page realm.
	assert.equal(membrane.read(el, 'readonlyProp'), 'fixed');

	// When a getter throws TypeError on a Proxy receiver, viaGetter falls back to Reflect.get; non-TypeError propagates.
	const raw = new FakeElement();
	Object.defineProperty(FakeElement.prototype, 'proxyFriendly', {
		configurable: true,
		get() {
			if (this !== raw) throw new TypeError('Illegal invocation');
			return 'direct';
		},
	});
	const proxiedEl = new Proxy(raw, {
		get(target, key, receiver) {
			if (key === 'proxyFriendly') return 'proxy-fallback';
			return Reflect.get(target, key, receiver);
		},
	});
	const proxiedView = membrane.toWorld(proxiedEl);
	assert.equal(proxiedView.proxyFriendly, 'proxy-fallback');
	assert.throws(
		() => membrane.toWorld(el).explodingProp,
		(err) =>
			err.name === 'RangeError' &&
			err.message === 'boom' &&
			err instanceof runInWorld('RangeError'),
	);

	// Subclassing a page constructor in the world realm keeps the subclass prototype,
	// preserves instanceof across both classes, and exposes own page properties.
	class BaseWidget {
		constructor(label) {
			this.label = label;
		}
		describe() {
			return 'base';
		}
		baseOnly() {
			return 'from-base';
		}
	}
	class CustomHasInstance {
		static [Symbol.hasInstance](value) {
			return value === 'magic';
		}
	}
	const WorldBase = membrane.toWorld(BaseWidget);
	const WorldCustom = membrane.toWorld(CustomHasInstance);
	const result = runInWorld(
		`
		class SubWidget extends __WorldBase {
			describe() { return 'sub:' + this.label; }
		}
		const inst = new SubWidget('ok');
		({
			isSub: inst instanceof SubWidget,
			isBase: inst instanceof __WorldBase,
			protoEq: Object.getPrototypeOf(inst) === SubWidget.prototype,
			label: inst.label,
			desc: inst.describe(),
			baseOnly: inst.baseOnly(),
			customMagic: 'magic' instanceof __WorldCustom,
			customOther: ({}) instanceof __WorldCustom,
		});
		`,
		{ __WorldBase: WorldBase, __WorldCustom: WorldCustom },
	);
	assert.equal(result.isSub, true);
	assert.equal(result.isBase, true);
	assert.equal(result.protoEq, true);
	assert.equal(result.label, 'ok');
	assert.equal(result.desc, 'sub:ok');
	assert.equal(result.baseOnly, 'from-base');
	assert.equal(result.customMagic, true);
	assert.equal(result.customOther, false);
});
