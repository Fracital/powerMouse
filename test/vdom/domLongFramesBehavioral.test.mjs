import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLongFrames() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { longFrames } from './src/inject/dom/modules/LongFrames.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-lf-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../modules/Unroute',
							`export const scopePrefix = () => 'https://proxy.test/stomp/';`,
						],
						[
							'../../positionMaps',
							`export const codes = new Map(); export const placeKept = () => null;`,
						],
						[
							'../../positionParts',
							`export const heldCodes = new Map(); export const placeOf = () => null;`,
						],
						[
							'../Client',
							`export const nativeScriptText = function () { return this._text ?? ''; };`,
						],
						[
							'../longEntryNatives',
							`
								export const nativeGetAttribute = function (name) { return this._attrs?.get(name) ?? null; };
								export const nativeQuery = function () { return []; };
							`,
						],
						[
							'./MutationObserver',
							`export const markerPrefix = () => 'data-stomp-';`,
						],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeTiming() {
	return {
		pageURL: (u) => {
			const s = String(u);
			if (s.includes('/routed/')) return s.replace('/routed/', '/orig/');
			if (s.includes('/inject.js')) return '';
			return s;
		},
		first(install, admit) {
			let done = false;
			return (entry) => {
				if (!done) {
					done = true;
					install(Reflect.getPrototypeOf(entry));
				}
				return admit ? admit(entry) : true;
			};
		},
		hookGetter(proto, name, fn) {
			const desc = Reflect.getOwnPropertyDescriptor(proto, name);
			if (!desc?.get) return undefined;
			const wrapped = function () {
				return fn(this, () => Reflect.apply(desc.get, this, []));
			};
			Reflect.defineProperty(proto, name, { ...desc, get: wrapped });
			return wrapped;
		},
		hookJSON(proto, patch) {
			const orig = proto.toJSON;
			if (typeof orig !== 'function') return undefined;
			const wrapped = function () {
				const json = Reflect.apply(orig, this, []);
				patch(json, this);
				return json;
			};
			proto.toJSON = wrapped;
			return wrapped;
		},
	};
}

test('longFrames filters foreign-origin and proxy scripts, unroutes sourceURL and invoker, and updates toJSON', async () => {
	const { longFrames } = await loadLongFrames();

	class FakeScript {
		constructor(opts) {
			this._invokerType = opts.invokerType ?? 'classic-script';
			this._sourceURL = opts.sourceURL ?? '';
			this._invoker = opts.invoker ?? '';
			this._window = opts.window ?? null;
			this._sourceFunctionName = opts.sourceFunctionName ?? 'fn';
			this._sourceCharPosition = opts.sourceCharPosition ?? -1;
		}
		get invokerType() {
			return this._invokerType;
		}
		get sourceURL() {
			return this._sourceURL;
		}
		get invoker() {
			return this._invoker;
		}
		get window() {
			return this._window;
		}
		get sourceFunctionName() {
			return this._sourceFunctionName;
		}
		get sourceCharPosition() {
			return this._sourceCharPosition;
		}
		toJSON() {
			return {
				invokerType: this._invokerType,
				sourceURL: this._sourceURL,
				invoker: this._invoker,
				window: this._window,
				sourceFunctionName: this._sourceFunctionName,
				sourceCharPosition: this._sourceCharPosition,
			};
		}
	}

	class FakeFrame {
		constructor(scripts) {
			this._scripts = scripts;
		}
		get scripts() {
			return this._scripts;
		}
		toJSON() {
			return { scripts: this._scripts };
		}
	}

	const topWin = {};
	const ownWin = {};
	const foreignWin = {
		__c: { proxiedTop: topWin, originKey: 'https://other.test' },
	};
	const client = {
		names: { client: '__c' },
		proxiedTop: topWin,
		originKey: 'https://example.test',
		global: ownWin,
	};
	client.global.Array = Array;
	client.global.Object = Object;
	client.global.document = {};

	const admit = longFrames(client, makeTiming());
	const ownScript = new FakeScript({
		sourceURL: 'https://proxy.test/routed/app.js',
		invoker: 'https://proxy.test/routed/app.js',
		window: ownWin,
	});
	const foreignScript = new FakeScript({
		sourceURL: 'https://proxy.test/routed/other.js',
		window: foreignWin,
	});
	const hostScript = new FakeScript({
		sourceURL: 'https://proxy.test/host/panel.js',
		window: ownWin,
	});

	const frame = new FakeFrame([ownScript, foreignScript, hostScript]);
	assert.equal(admit(frame), true);
	const scripts = frame.scripts;
	assert.equal(scripts.length, 1);
	assert.equal(scripts[0].sourceURL, 'https://proxy.test/orig/app.js');
	assert.equal(scripts[0].invoker, 'https://proxy.test/orig/app.js');

	const json = frame.toJSON();
	assert.equal(json.scripts.length, 1);
	assert.equal(json.scripts[0].sourceURL, 'https://proxy.test/orig/app.js');
	assert.equal(Object.isFrozen(scripts), true);
});
