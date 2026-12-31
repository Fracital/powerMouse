import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as TrustedParseModule } from './src/inject/dom/modules/TrustedParse.ts';
				export { default as AnimationFramesModule } from './src/inject/dom/modules/AnimationFrames.ts';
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
				name: 'tp-af-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/pool$/, 'pool'],
						[/siteWindows$/, 'siteWindows'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `
								export class LazyMap extends Map {}
								export class LazySet extends Set {}
							`,
							Client: `export function addDocumentOpenListener() {}`,
							pool: `export const Pool = { AnimationRequest: 5, TimeOrigin: 6 };`,
							siteWindows: `export function mainFrameElsewhere() { return false; }`,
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

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('TrustedParseModule defers until ttActive and gates parseHTMLUnsafe and parseFromString', async () => {
	const { TrustedParseModule } = await loadModules();

	const calls = [];
	const ttCalls = [];
	class FakeDocument {
		static parseHTMLUnsafe(html) {
			calls.push(['parseHTMLUnsafe', html]);
			return `doc:${html}`;
		}
	}
	class FakeDOMParser {
		parseFromString(html, mime) {
			calls.push(['parseFromString', html, mime]);
			return `parsed:${html}`;
		}
	}
	const client = {
		scriptFacts: { ttActive: false },
		untrusted: null,
		global: { Document: FakeDocument, DOMParser: FakeDOMParser },
		trustedTypesRequired: () => true,
		trustedValue: (v, type, sink) => {
			ttCalls.push([v, type, sink]);
			return v;
		},
		obfuscateHTMLTags: (s) => `OBF(${s})`,
		getModule: () => proxyModule,
	};

	const mod = new TrustedParseModule(client);
	mod.apply();
	// Not wrapped yet while ttActive is false
	assert.equal(FakeDocument.parseHTMLUnsafe('<b>1</b>'), 'doc:<b>1</b>');
	assert.equal(ttCalls.length, 0);

	// Activating ttActive and calling untrusted() installs both hooks
	client.scriptFacts.ttActive = true;
	client.untrusted();

	assert.equal(FakeDocument.parseHTMLUnsafe('<b>2</b>'), 'doc:OBF(<b>2</b>)');
	const parser = new FakeDOMParser();
	assert.equal(
		parser.parseFromString('<i>3</i>', 'text/html'),
		'parsed:OBF(<i>3</i>)',
	);
	assert.deepEqual(ttCalls, [
		['<b>2</b>', 'TrustedHTML', 'Document parseHTMLUnsafe'],
		['<i>3</i>', 'TrustedHTML', 'DOMParser parseFromString'],
	]);
});

test('AnimationFramesModule parks callbacks in hidden cross-origin frames and flushes on reveal', async () => {
	const { AnimationFramesModule } = await loadModules();

	let nextId = 1;
	const rafQueue = [];
	const observers = [];
	const winListeners = new Map();
	class FakeObserver {
		constructor(cb) {
			this.cb = cb;
			this.disconnected = false;
			observers.push(this);
		}
		observe() {}
		disconnect() {
			this.disconnected = true;
		}
	}
	const frameEl = { ownerDocument: {} };
	const global = {
		document: {},
		performance: { timeOrigin: 100 },
		IntersectionObserver: FakeObserver,
		EventTarget: {
			prototype: {
				addEventListener(type, fn) {
					let list = winListeners.get(type);
					if (!list) winListeners.set(type, (list = []));
					list.push(fn);
				},
			},
		},
		Element: { prototype: { getClientRects: () => [] } },
		requestAnimationFrame(cb) {
			const id = nextId++;
			rafQueue.push({ id, cb });
			return id;
		},
		cancelAnimationFrame() {},
	};
	const pool = [];
	const client = {
		global,
		pool,
		nested: true,
		sandboxedOpaque: false,
		url: { url: new URL('https://child.example/') },
		topOrigin: 'https://parent.example',
		parent: { __stomp: { nested: false } },
		names: { client: '__stomp' },
		nativeFrameElement: () => frameEl,
		getModule: () => proxyModule,
	};

	new AnimationFramesModule(client).apply();
	assert.equal(typeof pool[5], 'function');
	assert.equal(pool[6], 100);
	assert.equal(observers.length, 1);

	// Hide frame via IntersectionObserver
	observers[0].cb([{ isIntersecting: false }]);

	const ran = [];
	const id1 = global.requestAnimationFrame((t) => ran.push(['c1', t]));
	const id2 = global.requestAnimationFrame((t) => ran.push(['c2', t]));
	global.requestAnimationFrame((t) => ran.push(['c3', t]));
	global.cancelAnimationFrame(id2);
	assert.ok(id1 > 0);

	// Tick queued frames while hidden -> callbacks are parked, not run
	for (const item of rafQueue.splice(0)) item.cb(10);
	assert.deepEqual(ran, []);

	// Reveal frame -> schedules flush and runs c1 then c3 (skipping cancelled c2)
	observers[0].cb([{ isIntersecting: true }]);
	for (const item of rafQueue.splice(0)) item.cb(25);
	assert.deepEqual(ran, [
		['c1', 25],
		['c3', 25],
	]);

	// pagehide disconnects observer
	for (const fn of winListeners.get('pagehide') ?? []) fn();
	assert.equal(observers[0].disconnected, true);
});
