import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLongTasks() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { longTasks } from './src/inject/dom/modules/LongTasks';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					const defs = {
						Proxy: 'export default class ProxyModule {}',
						ownCollections: 'export class LazyWeakMap extends WeakMap {}',
						longEntryNatives: `
							export const nativeEntryName = { get() { return this._name; } };
							export function nativeFrameElement() { return this._frameElement ?? null; }
							export function nativeContentWindow() { return this._contentWindow ?? null; }
							export function nativeGetAttribute(name) { return this._attrs?.[name] ?? null; }
							export function nativeQuery(sel) { return globalThis.__testFrames ? globalThis.__testFrames(sel) : []; }
						`,
						MutationObserver: `export function markerPrefix() { return '__stomp_'; }`,
					};
					build.onResolve(
						{
							filter:
								/(?:modules\/Proxy|ownCollections|longEntryNatives|MutationObserver)$/,
						},
						(args) => {
							const key = args.path.split('/').pop();
							return { path: key, namespace: 'stub' };
						},
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						loader: 'js',
						contents: defs[args.path] ?? 'export {};',
					}));
				},
			},
		],
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeTiming() {
	return {
		pageURL(url) {
			return typeof url === 'string' && url.startsWith('/stomp/')
				? url.slice('/stomp/'.length)
				: url;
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
			if (!desc?.get) return;
			Reflect.defineProperty(proto, name, {
				...desc,
				get() {
					return fn(this, () => Reflect.apply(desc.get, this, []));
				},
			});
		},
		hookJSON(proto, patch) {
			const orig = proto.toJSON;
			const wrapped = function () {
				const json = orig.call(this);
				patch(json, this);
				return json;
			};
			proto.toJSON = wrapped;
			return wrapped;
		},
	};
}

class FakeCulprit {
	constructor({ type, src = '', id = '', name = '' }) {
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
			containerType: this.containerType,
			containerSrc: this.containerSrc,
			containerId: this.containerId,
			containerName: this.containerName,
		};
	}
}

class FakeEntry {
	constructor(name) {
		this._name = name;
	}
	get name() {
		return this._name;
	}
}

class FakeTask extends FakeEntry {
	constructor(name, attribution) {
		super(name);
		this._attribution = attribution;
	}
	get attribution() {
		return this._attribution;
	}
	toJSON() {
		return { name: this.name, attribution: this.attribution };
	}
}

test('longTasks masks top-level/cross-origin tasks, hides cross-site tasks, and unroutes containerSrc', async () => {
	const { longTasks } = await loadLongTasks();
	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	const sameFrame = {
		_attrs: {
			src: '/stomp/https://app.test/sub.html',
			__stomp_src: './sub.html',
			id: 'f1',
			name: '',
		},
		_contentWindow: {
			__c: { siteKey: 'app.test', originKey: 'https://app.test' },
		},
	};
	const subOriginFrame = {
		_attrs: { src: '/stomp/https://sub.app.test/x.html', id: 'f2', name: '' },
		_contentWindow: {
			__c: { siteKey: 'app.test', originKey: 'https://sub.app.test' },
		},
	};
	const crossSiteFrame = {
		_attrs: { src: '/stomp/https://evil.test/ad.html', id: 'f3', name: '' },
		_contentWindow: {
			__c: { siteKey: 'evil.test', originKey: 'https://evil.test' },
		},
	};

	globalThis.__testFrames = () => [sameFrame, subOriginFrame, crossSiteFrame];

	try {
		const topClient = {
			global: { Array, document: {}, PerformanceEntry: FakeEntry },
			names: { client: '__c' },
			nested: false,
			siteKey: 'app.test',
			originKey: 'https://app.test',
			getModule: () => proxyModule,
		};
		const admit = longTasks(topClient, makeTiming());

		// Top-level self task reads culprit as window.
		const selfTask = new FakeTask('self', [
			new FakeCulprit({
				type: 'iframe',
				src: 'https://host.test/frame',
				id: 'host',
			}),
		]);
		assert.equal(admit(selfTask), true);
		assert.equal(selfTask.attribution[0].containerType, 'window');
		assert.equal(selfTask.attribution[0].containerSrc, '');

		// Top-level sibling/host tasks are hidden.
		assert.equal(admit(new FakeTask('same-origin', [])), false);
		assert.equal(admit(new FakeTask('cross-origin-unreachable', [])), false);

		// Same-origin descendant shows written __stomp_src.
		const sameDesc = new FakeTask('same-origin-descendant', [
			new FakeCulprit({
				type: 'iframe',
				src: '/stomp/https://app.test/sub.html',
				id: 'f1',
			}),
		]);
		assert.equal(admit(sameDesc), true);
		assert.equal(sameDesc.attribution[0].containerSrc, './sub.html');
		assert.equal(sameDesc.toJSON().attribution[0].containerSrc, './sub.html');

		// Same-site cross-origin descendant renames and reads as window.
		const subDesc = new FakeTask('same-origin-descendant', [
			new FakeCulprit({
				type: 'iframe',
				src: '/stomp/https://sub.app.test/x.html',
				id: 'f2',
			}),
		]);
		assert.equal(admit(subDesc), true);
		assert.equal(subDesc.name, 'cross-origin-descendant');
		assert.equal(subDesc.attribution[0].containerType, 'window');

		// Cross-site descendant is hidden.
		const evilDesc = new FakeTask('same-origin-descendant', [
			new FakeCulprit({
				type: 'iframe',
				src: '/stomp/https://evil.test/ad.html',
				id: 'f3',
			}),
		]);
		assert.equal(admit(evilDesc), false);
	} finally {
		delete globalThis.__testFrames;
	}
});
