import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleActivationGates() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { activationGates, gated, walkInput } from './src/inject/dom/activationGates.ts';
				export { __setState } from './src/inject/dom/activation';
				export { __setReachable } from './src/inject/dom/modules/Context';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-ag-deps',
				setup(build) {
					build.onResolve({ filter: /nativeErrors$/ }, () => ({
						path: 'stub-ne',
						namespace: 'stub-ne',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ne' }, () => ({
						contents: `export const withStack = (e) => e;`,
						loader: 'js',
					}));
					build.onResolve({ filter: /activation$/ }, () => ({
						path: 'stub-act',
						namespace: 'stub-act',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-act' }, () => ({
						contents: `
							let _state = 0;
							export const LIFESPAN = 5000;
							export const nativeLength = null;
							export function __setState(v) { _state = v; }
							export function activationState() { return _state; }
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Context$/ }, () => ({
						path: 'stub-ctx',
						namespace: 'stub-ctx',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ctx' }, () => ({
						contents: `
							let _reachable = false;
							export function __setReachable(v) { _reachable = v; }
							export function reachableClients() { return _reachable; }
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /siteWindows$/ }, () => ({
						path: 'stub-sw',
						namespace: 'stub-sw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sw' }, () => ({
						contents: `export function siteWindows() { return {}; }`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeRealm() {
	class FakeDOMException extends Error {
		constructor(message, name) {
			super(message);
			this.name = name;
		}
	}
	class UserActivation {}
	Object.defineProperty(
		UserActivation.prototype,
		'isActive',
		Object.getOwnPropertyDescriptor(
			{
				get isActive() {
					return true;
				},
			},
			'isActive',
		),
	);
	Object.defineProperty(
		UserActivation.prototype,
		'hasBeenActive',
		Object.getOwnPropertyDescriptor(
			{
				get hasBeenActive() {
					return true;
				},
			},
			'hasBeenActive',
		),
	);
	class Navigator {}
	Object.defineProperty(
		Navigator.prototype,
		'clipboard',
		Object.getOwnPropertyDescriptor(
			{
				get clipboard() {
					return {};
				},
			},
			'clipboard',
		),
	);
	Navigator.prototype.vibrate = function vibrate() {
		return true;
	};
	class Element {}
	Element.prototype.requestFullscreen = function requestFullscreen() {
		return 'native-fs';
	};
	class HTMLInputElement extends Element {}
	HTMLInputElement.prototype.showPicker = function showPicker() {
		return 'native-picker';
	};
	class Document {}
	Document.prototype.execCommand = function execCommand() {
		return true;
	};
	class HTMLMediaElement extends Element {}
	HTMLMediaElement.prototype.play = function play() {
		return Promise.resolve('native-play');
	};
	class DocumentPictureInPicture {}
	DocumentPictureInPicture.prototype.requestWindow = function requestWindow() {
		return 'native-pip';
	};

	const global = {
		Promise,
		TypeError,
		DOMException: FakeDOMException,
		UserActivation,
		Navigator,
		Element,
		HTMLInputElement,
		Document,
		HTMLMediaElement,
		DocumentPictureInPicture,
		showOpenFilePicker: function showOpenFilePicker() {
			return 'native-file';
		},
		document: { hasFocus: () => true },
	};
	return global;
}

function makeClient(global, overrides = {}) {
	return {
		global,
		proxiedTop: global,
		origin: 'https://app.test',
		topOrigin: 'https://app.test',
		sandboxFlags: null,
		sandboxedOpaque: false,
		names: { client: '__c' },
		config: {},
		allows: () => false,
		nativeFrameElement: () => null,
		activation: { walked: -Infinity, own: -Infinity },
		...overrides,
	};
}

test('activationGates hooks UserActivation, defers Clipboard, and skips DocumentPiP in subframes', async () => {
	const { activationGates } = await bundleActivationGates();
	const global = makeRealm();
	const parentWin = {};
	const client = makeClient(global, { proxiedTop: parentWin });

	const wrapped = [];
	const proxyModule = {
		wrapFunction(native, body) {
			wrapped.push({ native: native.name, body });
			return function (...args) {
				return body(native, this, args);
			};
		},
	};
	const bodies = [() => {}, () => {}, () => {}];
	activationGates(client, proxyModule, bodies);

	assert.ok(wrapped.some((w) => w.native === 'get isActive'));
	assert.ok(wrapped.some((w) => w.native === 'get hasBeenActive'));
	assert.ok(wrapped.some((w) => w.native === 'get clipboard'));
	assert.ok(wrapped.some((w) => w.native === 'requestFullscreen'));
	// Subframe must NOT hook DocumentPictureInPicture.requestWindow
	assert.equal(
		wrapped.some((w) => w.native === 'requestWindow'),
		false,
	);
});

test('gated enforces proxy-only transient and sticky activation rules', async () => {
	const mod = await bundleActivationGates();
	const global = makeRealm();
	const client = makeClient(global);

	// state 4 = proxy-only transient (bit 2 set, bit 0 clear)
	mod.__setState(4);
	const el = new global.Element();
	await assert.rejects(
		() => mod.gated(client, global.Element.prototype.requestFullscreen, el, []),
		(err) =>
			err instanceof TypeError && /Permissions check failed/.test(err.message),
	);

	// state 5 = native transient (bit 0 and bit 2 set) -> passes through
	mod.__setState(5);
	assert.equal(
		mod.gated(client, global.Element.prototype.requestFullscreen, el, []),
		'native-fs',
	);

	// showOpenFilePicker refuses opaque sandboxed doc
	mod.__setState(1);
	const opaqueClient = makeClient(global, { sandboxedOpaque: true });
	await assert.rejects(
		() => mod.gated(opaqueClient, global.showOpenFilePicker, global, []),
		(err) => err.name === 'SecurityError' && /Sandboxed/.test(err.message),
	);

	// HTMLInputElement.showPicker throws NotAllowedError on proxy-only transient
	mod.__setState(4);
	const input = new global.HTMLInputElement();
	input.disabled = false;
	input.readOnly = false;
	assert.throws(
		() =>
			mod.gated(
				client,
				global.HTMLInputElement.prototype.showPicker,
				input,
				[],
			),
		(err) => err.name === 'NotAllowedError',
	);
	// disabled input passes through
	input.disabled = true;
	assert.equal(
		mod.gated(client, global.HTMLInputElement.prototype.showPicker, input, []),
		'native-picker',
	);

	// execCommand('copy') returns false on proxy-only transient; 'bold' passes through
	const doc = new global.Document();
	assert.equal(
		mod.gated(client, global.Document.prototype.execCommand, doc, ['copy']),
		false,
	);
	assert.equal(
		mod.gated(client, global.Document.prototype.execCommand, doc, ['bold']),
		true,
	);

	// state 8 = proxy-only sticky (bit 3 set, bit 1 clear)
	mod.__setState(8);
	const nav = new global.Navigator();
	assert.equal(
		mod.gated(client, global.Navigator.prototype.vibrate, nav, [50]),
		false,
	);
	const media = new global.HTMLMediaElement();
	media.muted = false;
	await assert.rejects(
		() => mod.gated(client, global.HTMLMediaElement.prototype.play, media, []),
		(err) => err.name === 'NotAllowedError',
	);

	// Foreign receiver failing brand check passes straight through to native
	assert.equal(
		mod.gated(client, global.Element.prototype.requestFullscreen, {}, []),
		'native-fs',
	);
});

test('walkInput marks ancestors own, unreachable siblings proxy-only, and throttles within WALK_GAP', async () => {
	const mod = await bundleActivationGates();
	const marks = [];
	const makeDocWin = (name, parent, children = []) => {
		const win = { length: children.length };
		children.forEach((c, i) => (win[i] = c));
		const client = {
			global: win,
			parent: parent ?? win,
			names: { client: '__c' },
			sandboxedOpaque: false,
			activation: { walked: -Infinity, own: -Infinity },
			markActivation(_other, fromProxy) {
				marks.push({ name, fromProxy });
			},
		};
		win.__c = client;
		return { win, client };
	};

	const childA = makeDocWin('childA', null);
	const childB = makeDocWin('childB', null);
	const top = makeDocWin('top', null, [childA.win, childB.win]);
	childA.client.parent = top.win;
	childB.client.parent = top.win;
	for (const d of [top, childA, childB]) {
		d.client.top = top.win;
		d.client.proxiedTop = top.win;
	}

	mod.__setReachable(false);
	mod.walkInput(childA.client);
	assert.deepEqual(marks, [
		{ name: 'top', fromProxy: false },
		{ name: 'childA', fromProxy: false },
		{ name: 'childB', fromProxy: true },
	]);

	// Immediate second call within WALK_GAP is throttled
	mod.walkInput(childA.client);
	assert.equal(marks.length, 3);
});
