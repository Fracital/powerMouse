import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { longFrames } from './src/inject/dom/modules/LongFrames.ts';
				export { longTasks } from './src/inject/dom/modules/LongTasks.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'long-entries-stubs',
				setup(build) {
					const stubs = [
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/positionMaps$/, 'positionMaps'],
						[/positionParts$/, 'positionParts'],
						[/Client$/, 'Client'],
						[/longEntryNatives$/, 'longEntryNatives'],
						[/MutationObserver$/, 'MutationObserver'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function scopePrefix() { return 'https://proxy.example/stomp/'; }`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							positionMaps: `
								export const codes = new Map();
								export function placeKept() { return null; }
							`,
							positionParts: `
								export const heldCodes = new Map();
								export function placeOf() { return null; }
							`,
							Client: `export const nativeScriptText = { get: () => '' };`,
							longEntryNatives: `
								export const nativeEntryName = { get() { return this._name; } };
								export const nativeFrameElement = function () { return this._frameElement ?? null; };
								export const nativeContentWindow = function () { return this._contentWindow ?? null; };
								export const nativeGetAttribute = function (n) { return this._attrs?.[n] ?? null; };
								export const nativeQuery = function () { return this._elements ?? []; };
							`,
							MutationObserver: `export function markerPrefix() { return 'data-s-'; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeTiming() {
	return {
		pageURL(u) {
			if (u.startsWith('https://proxy.example/stomp/r/')) {
				return u.slice('https://proxy.example/stomp/r/'.length);
			}
			if (u.includes('/inject.js')) return '';
			return u;
		},
		hookGetter(proto, name, wrap) {
			const desc = Reflect.getOwnPropertyDescriptor(proto, name);
			Reflect.defineProperty(proto, name, {
				...desc,
				get() {
					return wrap(this, () => desc.get.call(this));
				},
			});
		},
		hookJSON(proto, wrap) {
			const orig = proto.toJSON;
			proto.toJSON = function () {
				const json = orig.call(this);
				wrap(json, this);
				return json;
			};
			return orig;
		},
		first(install, admit) {
			let installed = false;
			return (entry) => {
				if (!installed) {
					installed = true;
					install(Reflect.getPrototypeOf(entry));
				}
				return admit ? admit(entry) : true;
			};
		},
	};
}

test('longFrames filters foreign/host scripts, unroutes URLs, and restores written invoker src', async () => {
	const { longFrames } = await loadModules();
	const timing = makeTiming();
	const top = {};
	const imgEl = {
		_attrs: {
			src: 'https://proxy.example/stomp/r/https://cdn.example/a.png',
			'data-s-src': 'https://cdn.example/a.png',
		},
	};
	const client = {
		names: { client: '__stomp' },
		proxiedTop: top,
		originKey: 'https://a.example',
		global: {
			Array,
			Object,
			location: { href: 'https://proxy.example/stomp/r/https://a.example/' },
			document: { _elements: [imgEl] },
		},
	};
	const sameOriginWin = {
		__stomp: { proxiedTop: top, originKey: 'https://a.example' },
	};
	const crossOriginWin = {
		__stomp: { proxiedTop: top, originKey: 'https://b.example' },
	};

	class FakeScript {
		constructor(init) {
			this._data = init;
		}
		get invokerType() {
			return this._data.invokerType;
		}
		get sourceURL() {
			return this._data.sourceURL;
		}
		get invoker() {
			return this._data.invoker;
		}
		get window() {
			return this._data.window;
		}
		get sourceFunctionName() {
			return this._data.sourceFunctionName ?? 'fn';
		}
		get sourceCharPosition() {
			return this._data.sourceCharPosition ?? 10;
		}
		toJSON() {
			return {
				sourceURL: this.sourceURL,
				invoker: this.invoker,
				sourceFunctionName: this.sourceFunctionName,
				sourceCharPosition: this.sourceCharPosition,
			};
		}
	}
	class FakeLoAF {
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

	const admit = longFrames(client, timing);
	const ownScript = new FakeScript({
		invokerType: 'event-listener',
		sourceURL: 'https://proxy.example/stomp/r/https://a.example/app.js',
		invoker:
			'IMG[src="https://proxy.example/stomp/r/https://cdn.example/a.png"].onload',
		window: sameOriginWin,
	});
	const hostScript = new FakeScript({
		invokerType: 'classic-script',
		sourceURL: 'https://proxy.example/host.js',
		invoker: 'https://proxy.example/host.js',
		window: client.global,
	});
	const crossScript = new FakeScript({
		invokerType: 'classic-script',
		sourceURL: 'https://proxy.example/stomp/r/https://b.example/x.js',
		invoker: '',
		window: crossOriginWin,
	});
	const proxyPromise = new FakeScript({
		invokerType: 'resolve-promise',
		sourceURL: 'https://proxy.example/stomp/inject.js',
		invoker: 'fetch',
		window: client.global,
	});

	const entry = new FakeLoAF([
		ownScript,
		hostScript,
		crossScript,
		proxyPromise,
	]);
	assert.equal(admit(entry), true);
	const shown = entry.scripts;
	assert.equal(shown.length, 2);
	assert.equal(shown[0].sourceURL, 'https://a.example/app.js');
	assert.equal(shown[0].invoker, 'IMG[src="https://cdn.example/a.png"].onload');
	// Proxy callback kept without source
	assert.equal(shown[1].sourceURL, '');
	assert.equal(shown[1].sourceFunctionName, '');
	assert.equal(shown[1].sourceCharPosition, -1);
});

test('longTasks hides cross-site tasks and renames same-site cross-origin descendants', async () => {
	const { longTasks } = await loadModules();
	const timing = makeTiming();

	const crossSiteFrame = {
		_attrs: {
			src: 'https://proxy.example/stomp/r/https://evil.example/',
			id: 'f1',
			name: '',
		},
		_contentWindow: {
			__stomp: {
				siteKey: 'https://evil.example:',
				originKey: 'https://evil.example',
			},
		},
	};
	const subOriginFrame = {
		_attrs: {
			src: 'https://proxy.example/stomp/r/https://b.a.example/',
			id: 'f2',
			name: '',
		},
		_contentWindow: {
			__stomp: {
				siteKey: 'https://a.example:',
				originKey: 'https://b.a.example',
			},
		},
	};
	class FakePerformanceEntry {
		get name() {
			return this._name;
		}
	}
	class FakeCulprit {
		constructor(init) {
			this._d = init;
		}
		get containerType() {
			return this._d.containerType;
		}
		get containerSrc() {
			return this._d.containerSrc;
		}
		get containerId() {
			return this._d.containerId;
		}
		get containerName() {
			return this._d.containerName;
		}
		toJSON() {
			return { ...this._d };
		}
	}
	class FakeTask extends FakePerformanceEntry {
		constructor(name, attribution) {
			super();
			this._name = name;
			this._attribution = attribution;
		}
		get attribution() {
			return this._attribution;
		}
		toJSON() {
			return { name: this._name, attribution: this._attribution };
		}
	}

	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
	const client = {
		names: { client: '__stomp' },
		siteKey: 'https://a.example:',
		originKey: 'https://a.example',
		nested: false,
		parent: null,
		global: {
			Array,
			PerformanceEntry: FakePerformanceEntry,
			document: { _elements: [crossSiteFrame, subOriginFrame] },
		},
		getModule: () => proxyModule,
	};

	const admit = longTasks(client, timing);

	const selfTask = new FakeTask('self', [
		new FakeCulprit({
			containerType: 'iframe',
			containerSrc: 'https://proxy.example/stomp/r/https://a.example/',
			containerId: 'host',
			containerName: '',
		}),
	]);
	assert.equal(admit(selfTask), true);
	assert.equal(selfTask.attribution[0].containerType, 'window');
	assert.equal(selfTask.attribution[0].containerSrc, '');

	const crossSiteTask = new FakeTask('same-origin-descendant', [
		new FakeCulprit({
			containerType: 'iframe',
			containerSrc: 'https://proxy.example/stomp/r/https://evil.example/',
			containerId: 'f1',
			containerName: '',
		}),
	]);
	assert.equal(admit(crossSiteTask), false);

	const subOriginTask = new FakeTask('same-origin-descendant', [
		new FakeCulprit({
			containerType: 'iframe',
			containerSrc: 'https://proxy.example/stomp/r/https://b.a.example/',
			containerId: 'f2',
			containerName: '',
		}),
	]);
	assert.equal(admit(subOriginTask), true);
	assert.equal(subOriginTask.name, 'cross-origin-descendant');
	assert.equal(subOriginTask.attribution[0].containerType, 'window');
});
