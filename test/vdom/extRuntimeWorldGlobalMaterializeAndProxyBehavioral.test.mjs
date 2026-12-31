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

function makeFixture({ access = null } = {}) {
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
		document: { get: () => deadDoc, configurable: false },
		chrome: { value: { old: true }, configurable: true },
		onclick: { value: null, configurable: true, enumerable: true },
		readOnlyAcc: { value: 'stale', configurable: true, enumerable: true },
		writeOnlyAcc: { value: 'stale', configurable: true, enumerable: true },
		setInterval: { value: undefined, configurable: true, enumerable: true },
		plainWeb: { value: 0, configurable: true, enumerable: true },
	});

	const pageProto = {
		tag: 'page-win-proto',
		addEventListener() {
			return 'page-add';
		},
	};
	const pageWin = Object.create(pageProto);
	let onclickHandler = null;
	let writtenValue = null;
	pageWin.location = 'https://initial.test/';
	pageWin.top = { topWin: true };
	pageWin.setInterval = function setInterval(fn) {
		fn();
		return 99;
	};
	pageWin.plainWeb = 7;

	Object.defineProperty(pageWin, 'onclick', {
		configurable: true,
		enumerable: true,
		get() {
			return onclickHandler;
		},
		set(v) {
			onclickHandler = v;
		},
	});
	Object.defineProperty(pageWin, 'readOnlyAcc', {
		configurable: true,
		enumerable: false,
		get() {
			return 'from-getter';
		},
	});
	Object.defineProperty(pageWin, 'writeOnlyAcc', {
		configurable: true,
		enumerable: false,
		set(v) {
			writtenValue = v;
		},
	});

	const listenerWrapped = [];
	const toPageCalls = [];
	const readCalls = [];
	const memberCalls = [];
	const worldWrapped = [];

	const page = {
		window: pageWin,
		natives: { document: { pageDoc: true } },
		reflect: Reflect,
		access: () => access,
	};
	const membrane = {
		ownOf: (obj, name) => Object.getOwnPropertyDescriptor(obj, name),
		member: (val, name) => {
			memberCalls.push(name);
			return val;
		},
		read: (obj, name) => {
			readCalls.push(name);
			return obj[name];
		},
		enter: (fn) => fn(),
		toWorld: (val) => {
			worldWrapped.push(val);
			return val;
		},
		toPage: (val) => {
			toPageCalls.push(val);
			return val;
		},
		listenerOf: (fn) => {
			listenerWrapped.push(fn);
			const wrapped = () => fn();
			return wrapped;
		},
	};

	const evaluated = [];
	const chrome = { id: 'ext-chrome' };
	const make = (makeGlobal) =>
		makeGlobal(realm, membrane, page, chrome, (code) => {
			evaluated.push(code);
			return 'eval-ok';
		});

	return {
		realm,
		targetProto,
		windowProto,
		deadDoc,
		pageProto,
		pageWin,
		listenerWrapped,
		toPageCalls,
		readCalls,
		memberCalls,
		worldWrapped,
		evaluated,
		chrome,
		getOnclick: () => onclickHandler,
		getWritten: () => writtenValue,
		make,
	};
}

test('makeGlobal wraps on* setters, accessor-only descriptors, TARGET_MEMBERS, and setInterval', async () => {
	const { makeGlobal } = await loadWorldGlobal();
	const f = makeFixture();
	const g = f.make(makeGlobal);

	// Prototype cleanup and dead document detachment.
	assert.equal(Object.getPrototypeOf(f.deadDoc), null);
	assert.equal(Object.hasOwn(f.targetProto, 'constructor'), false);
	assert.equal(Object.hasOwn(f.windowProto, 'constructor'), false);
	assert.equal(Object.hasOwn(f.targetProto, 'addEventListener'), false);
	assert.equal(Object.hasOwn(f.targetProto, 'removeEventListener'), false);
	assert.equal(Object.hasOwn(f.targetProto, 'dispatchEvent'), false);
	assert.equal(Object.hasOwn(f.targetProto, 'when'), false);

	// Lazy target member materializes via membrane.read.
	assert.equal(g.addEventListener(), 'page-add');
	assert.deepEqual(f.readCalls, ['addEventListener']);

	// on* setter routes functions through listenerOf and non-functions through toPage.
	const handler = () => 'clicked';
	g.onclick = handler;
	assert.deepEqual(f.listenerWrapped, [handler]);
	assert.equal(typeof f.getOnclick(), 'function');
	assert.notEqual(f.getOnclick(), handler);
	assert.equal(g.onclick, f.getOnclick());
	assert.equal(f.memberCalls.includes('onclick'), true);

	g.onclick = null;
	assert.deepEqual(f.toPageCalls, [null]);
	assert.equal(f.getOnclick(), null);

	// Getter-only and setter-only descriptors preserve undefined counterparts.
	const roDesc = Object.getOwnPropertyDescriptor(g, 'readOnlyAcc');
	assert.equal(typeof roDesc?.get, 'function');
	assert.equal(roDesc?.set, undefined);
	assert.equal(g.readOnlyAcc, 'from-getter');

	const woDesc = Object.getOwnPropertyDescriptor(g, 'writeOnlyAcc');
	assert.equal(woDesc?.get, undefined);
	assert.equal(typeof woDesc?.set, 'function');
	g.writeOnlyAcc = 'sent';
	assert.equal(f.getWritten(), 'sent');

	// setInterval wraps string handlers to evaluate in the world.
	assert.equal(g.setInterval('1 + 1', 10), 99);
	assert.deepEqual(f.evaluated, ['1 + 1']);

	// realm.globalThis points to the proxy.
	assert.equal(f.realm.globalThis, g);
});

test('makeGlobal proxy traps cover descriptor materialization, special sets, fallback access, has, and getPrototypeOf', async () => {
	const { makeGlobal } = await loadWorldGlobal();
	const f = makeFixture({ access: null });
	const g = f.make(makeGlobal);

	// Inspecting descriptor of a lazy web global materializes it immediately.
	const desc1 = Object.getOwnPropertyDescriptor(g, 'plainWeb');
	assert.equal(desc1?.value, 7);
	assert.equal(desc1?.get, undefined);

	// Re-inspecting already materialized descriptor returns the same data descriptor.
	const desc2 = Object.getOwnPropertyDescriptor(g, 'plainWeb');
	assert.equal(desc2?.value, 7);

	// Fallback location/top access when page.access() is undefined.
	assert.equal(g.location, 'https://initial.test/');
	assert.equal(g.top, f.pageWin.top);
	g.location = 'https://next.test/';
	assert.equal(f.pageWin.location, 'https://next.test/');
	assert.equal(f.toPageCalls.includes('https://next.test/'), true);

	// Writing to other special keys returns true and leaves them unchanged.
	// (document is a non-configurable getter-only accessor on real windows, so Proxy invariant forbids returning true.)
	g.top = 'nope';
	g.chrome = 'nope';
	g.window = 'nope';
	g.self = 'nope';
	g.globalThis = 'nope';
	g.frames = 'nope';
	assert.equal(g.chrome, f.chrome);
	assert.equal(g.window, g);
	assert.equal(g.self, g);
	assert.equal(g.globalThis, g);
	assert.equal(g.frames, g);
	assert.deepEqual(g.document, { pageDoc: true });

	// `has` trap reports true for special keys even when deleted from realm.
	assert.equal('chrome' in g, true);
	assert.equal('location' in g, true);
	assert.equal('top' in g, true);

	// `getPrototypeOf` wraps the page window's prototype through toWorld.
	assert.equal(Object.getPrototypeOf(g), f.pageProto);
	assert.equal(f.worldWrapped.includes(f.pageProto), true);
});
