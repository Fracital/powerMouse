import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorldGlobal() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { makeGlobal } from './src/extensions/runtime/world/global.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('makeGlobal isolates realm globals, lazily materializes web members, nulls customElements, and wraps timers', async () => {
	const { makeGlobal } = await loadWorldGlobal();

	const targetProto = {
		constructor: function EventTarget() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {},
		when() {},
	};
	const namedProto = Object.create(targetProto);
	const windowProto = Object.create(namedProto);
	windowProto.constructor = function Window() {};

	const deadDoc = { dead: true };
	const realm = Object.create(windowProto);
	Object.defineProperties(realm, {
		Array: { value: Array, configurable: true },
		chrome: { value: { old: true }, configurable: true },
		document: { get: () => deadDoc, configurable: false },
		customElements: {
			value: { page: true },
			configurable: true,
			enumerable: true,
		},
		innerWidth: { value: 0, configurable: true, enumerable: true },
		setTimeout: { value: undefined, configurable: true, enumerable: true },
		title: { value: 'dead', configurable: true, enumerable: true },
	});

	const pageDoc = { pageDoc: true };
	const pageLocation = { href: 'https://example.test/' };
	const pageWin = {
		innerWidth: 1280,
		location: pageLocation,
		top: null,
		setTimeout(fn) {
			fn();
			return 42;
		},
	};
	pageWin.top = pageWin;

	let pageTitle = 'hello';
	Object.defineProperty(pageWin, 'title', {
		configurable: true,
		enumerable: true,
		get() {
			return pageTitle;
		},
		set(v) {
			pageTitle = v;
		},
	});

	const pageSetCalls = [];
	const page = {
		window: pageWin,
		natives: { document: pageDoc },
		reflect: Reflect,
		access: () => ({
			get2: (obj, key) => obj[key],
			set2: (obj, key, op, val) => {
				pageSetCalls.push([key, val]);
				return op(obj, key, val);
			},
		}),
	};

	const materialized = [];
	const membrane = {
		ownOf: (obj, name) => Object.getOwnPropertyDescriptor(obj, name),
		member: (val) => val,
		read: (obj, name) => {
			materialized.push(name);
			return obj[name];
		},
		enter: (fn) => fn(),
		toWorld: (val) => val,
		toPage: (val) => val,
		listenerOf: (fn) => fn,
	};

	const evaluated = [];
	const chrome = { runtime: { id: 'ext-1' } };
	const worldGlobal = makeGlobal(realm, membrane, page, chrome, (code) => {
		evaluated.push(code);
		return 'evaled';
	});

	// Own-global aliases return the proxy itself.
	assert.equal(worldGlobal.window, worldGlobal);
	assert.equal(worldGlobal.self, worldGlobal);
	assert.equal(worldGlobal.globalThis, worldGlobal);
	assert.equal(worldGlobal.frames, worldGlobal);
	assert.equal(worldGlobal.Array, Array);
	assert.equal(worldGlobal.chrome, chrome);
	assert.equal('chrome' in realm, false);
	assert.equal(worldGlobal.document, pageDoc);
	assert.equal(worldGlobal.location, pageLocation);
	assert.equal(worldGlobal.top, pageWin);
	assert.equal(Object.getPrototypeOf(deadDoc), null);

	// customElements is null in isolated worlds.
	assert.equal(worldGlobal.customElements, null);

	// Lazy value and accessor materialization.
	assert.equal(worldGlobal.innerWidth, 1280);
	assert.equal(worldGlobal.title, 'hello');
	worldGlobal.title = 'updated';
	assert.equal(pageTitle, 'updated');

	// Setting world-local property does not leak to page window.
	worldGlobal.myExpando = 99;
	assert.equal(worldGlobal.myExpando, 99);
	assert.equal(pageWin.myExpando, undefined);

	// Setting location routes through page.access().set2.
	worldGlobal.location = 'https://other.test/';
	assert.deepEqual(pageSetCalls, [['location', 'https://other.test/']]);

	// String timer handler runs through evaluate callback.
	assert.equal(worldGlobal.setTimeout('tick()'), 42);
	assert.deepEqual(evaluated, ['tick()']);
	assert.ok(Array.isArray(materialized));
});
