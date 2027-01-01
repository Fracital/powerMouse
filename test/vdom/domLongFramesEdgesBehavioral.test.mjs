import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLongFrames() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { longFrames } from './src/inject/dom/modules/LongFrames';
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
						Unroute: `export function scopePrefix() { return 'https://proxy.test/stomp'; }`,
						ownCollections: `export class LazyWeakMap extends WeakMap {}`,
						positionMaps: `export const codes = new Map(); export function placeKept() { return null; }`,
						positionParts: `export const heldCodes = new Map(); export function placeOf() { return null; }`,
						Client: `export const nativeScriptText = { get() { return ''; } };`,
						longEntryNatives: `
							export function nativeGetAttribute(name) { return this._attrs?.[name] ?? null; }
							export function nativeQuery(sel) { return globalThis.__testQuery ? globalThis.__testQuery(sel) : []; }
						`,
						MutationObserver: `export function markerPrefix() { return '__stomp_'; }`,
					};
					build.onResolve(
						{
							filter:
								/(?:Unroute|ownCollections|positionMaps|positionParts|\.\.\/Client|longEntryNatives|MutationObserver)$/,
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

test('longFrames filters foreign/host scripts, anonymizes internal callbacks, and unroutes element invokers', async () => {
	const { longFrames } = await loadLongFrames();

	const topToken = {};
	const client = {
		global: {
			Array,
			Object,
			document: {},
			location: { href: 'https://proxy.test/stomp/https://app.test/' },
		},
		names: { client: '__c' },
		proxiedTop: topToken,
		originKey: 'https://app.test',
	};

	const timing = {
		pageURL(url) {
			if (url.startsWith('https://proxy.test/stomp/')) {
				return url.slice('https://proxy.test/stomp/'.length);
			}
			if (url.startsWith('https://proxy.test/internal/')) {
				return '';
			}
			return url;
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
			proto.toJSON = function () {
				const json = orig.call(this);
				patch(json, this);
				return json;
			};
		},
	};

	class FakeScript {
		constructor(fields) {
			this._f = fields;
		}
		get invokerType() {
			return this._f.invokerType;
		}
		get sourceURL() {
			return this._f.sourceURL;
		}
		get invoker() {
			return this._f.invoker;
		}
		get window() {
			return this._f.window;
		}
		get sourceFunctionName() {
			return this._f.sourceFunctionName ?? '';
		}
		get sourceCharPosition() {
			return this._f.sourceCharPosition ?? -1;
		}
		toJSON() {
			return {
				invokerType: this.invokerType,
				sourceURL: this.sourceURL,
				invoker: this.invoker,
				sourceCharPosition: this.sourceCharPosition,
			};
		}
	}

	class FakeLoaf {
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

	globalThis.__testQuery = () => [
		{
			_attrs: {
				src: 'https://proxy.test/stomp/https://cdn.test/a.png',
				__stomp_src: './a.png',
			},
		},
	];

	try {
		const admit = longFrames(client, timing);
		const sameOriginScript = new FakeScript({
			invokerType: 'classic-script',
			sourceURL: 'https://proxy.test/stomp/https://app.test/main.js',
			invoker: 'https://proxy.test/stomp/https://app.test/main.js',
			window: client.global,
			sourceCharPosition: 42,
		});
		const hostScript = new FakeScript({
			invokerType: 'classic-script',
			sourceURL: 'https://proxy.test/host.js',
			invoker: 'https://proxy.test/host.js',
			window: client.global,
		});
		const crossOriginWindowScript = new FakeScript({
			invokerType: 'event-listener',
			sourceURL: 'https://proxy.test/stomp/https://other.test/x.js',
			invoker: 'BUTTON.onclick',
			window: {
				__c: { proxiedTop: topToken, originKey: 'https://other.test' },
			},
		});
		const internalCallback = new FakeScript({
			invokerType: 'resolve-promise',
			sourceURL: 'https://proxy.test/internal/bundle.js',
			invoker:
				'IMG[src="https://proxy.test/stomp/https://cdn.test/a.png"].onload',
			window: client.global,
			sourceCharPosition: 100,
		});

		const loaf = new FakeLoaf([
			sameOriginScript,
			hostScript,
			crossOriginWindowScript,
			internalCallback,
		]);
		assert.equal(admit(loaf), true);

		const shown = loaf.scripts;
		assert.equal(shown.length, 2);
		assert.equal(shown[0].sourceURL, 'https://app.test/main.js');
		assert.equal(shown[0].invoker, 'https://app.test/main.js');
		assert.equal(shown[0].sourceCharPosition, 42);
		assert.equal(shown[1].sourceURL, '');
		assert.equal(shown[1].sourceCharPosition, -1);
		assert.equal(shown[1].invoker, 'IMG[src="./a.png"].onload');
		assert.equal(loaf.toJSON().scripts.length, 2);
	} finally {
		delete globalThis.__testQuery;
	}
});
