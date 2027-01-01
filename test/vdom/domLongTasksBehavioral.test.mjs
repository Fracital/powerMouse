import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLongTasks() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { longTasks } from './src/inject/dom/modules/LongTasks.ts';`,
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
				name: 'stub-lt-deps',
				setup(build) {
					const stubs = new Map([
						['../../modules/Proxy', `export default class ProxyModule {}`],
						[
							'../longEntryNatives',
							`
								export const nativeEntryName = {
									get() { return this._name; },
								};
								export const nativeContentWindow = function () { return this._cw; };
								export const nativeFrameElement = function () { return this._fe ?? null; };
								export const nativeGetAttribute = function (name) { return this._attrs?.get(name) ?? null; };
								export const nativeQuery = function () { return this._frames ?? []; };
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
		pageURL: (u) =>
			String(u).includes('/routed/')
				? String(u).replace('/routed/', '/orig/')
				: '',
		first(install, admit) {
			let done = false;
			return (entry) => {
				if (!done) {
					done = true;
					install(Reflect.getPrototypeOf(entry));
				}
				return admit(entry);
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

test('longTasks filters cross-site descendants, renames cross-origin descendants, and hides containerSrc for window views', async () => {
	const { longTasks } = await loadLongTasks();

	class FakeCulprit {
		constructor(type, src, id = '', name = '') {
			this._type = type;
			this._src = src;
			this._id = id;
			this._name = name;
		}
		get containerType() {
			return this._type;
		}
		get containerSrc() {
			return this._src;
		}
		get containerId() {
			return this._id;
		}
		get containerName() {
			return this._name;
		}
		toJSON() {
			return {
				containerType: this._type,
				containerSrc: this._src,
				containerId: this._id,
				containerName: this._name,
			};
		}
	}

	class FakeEntry {
		constructor(name, attribution) {
			this._name = name;
			this._attribution = attribution;
		}
		get name() {
			return this._name;
		}
		get attribution() {
			return this._attribution;
		}
		toJSON() {
			return { name: this._name, attribution: this._attribution };
		}
	}

	const frameCrossSite = {
		_attrs: new Map([['src', 'https://proxy.test/routed/ad.html']]),
		_cw: { __c: { siteKey: 'ad.test', originKey: 'https://ad.test' } },
	};
	const frameCrossOriginSameSite = {
		_attrs: new Map([
			['src', 'https://proxy.test/routed/sub.html'],
			['data-stomp-src', 'https://sub.example.test/page'],
		]),
		_cw: {
			__c: { siteKey: 'example.test', originKey: 'https://sub.example.test' },
		},
	};
	const client = {
		names: { client: '__c' },
		siteKey: 'example.test',
		originKey: 'https://example.test',
		nested: false,
		parent: null,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			Array,
			PerformanceEntry: FakeEntry,
			document: { _frames: [frameCrossSite, frameCrossOriginSameSite] },
		},
	};

	const admit = longTasks(client, makeTiming());

	// Top page 'self' task reads as containerType 'window'.
	const selfTask = new FakeEntry('self', [
		new FakeCulprit('iframe', 'https://proxy.test/routed/host.html'),
	]);
	assert.equal(admit(selfTask), true);
	const selfAttr = selfTask.attribution[0];
	assert.equal(selfAttr.containerType, 'window');
	assert.equal(selfAttr.containerSrc, '');

	// Cross-site descendant is hidden from the page.
	const adTask = new FakeEntry('same-origin-descendant', [
		new FakeCulprit('iframe', 'https://proxy.test/routed/ad.html'),
	]);
	assert.equal(admit(adTask), false);

	// Same-site cross-origin descendant is renamed and has no container.
	const subTask = new FakeEntry('same-origin-descendant', [
		new FakeCulprit('iframe', 'https://proxy.test/routed/sub.html'),
	]);
	assert.equal(admit(subTask), true);
	assert.equal(subTask.name, 'cross-origin-descendant');
	assert.equal(subTask.toJSON().name, 'cross-origin-descendant');
	assert.equal(subTask.toJSON().attribution[0].containerType, 'window');

	// Top-level 'same-origin' (host/other tab) task is hidden.
	const foreignTask = new FakeEntry('same-origin', []);
	assert.equal(admit(foreignTask), false);
});
