import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigatorModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as NavigatorModule } from './src/inject/dom/modules/Navigator.ts';
				export { defCalls } from './src/inject/dom/deferred';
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
				name: 'navigator-stubs',
				setup(build) {
					const stubs = [
						[/routeURL$/, 'routeURL'],
						[/StompURL$/, 'StompURL'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Fetch$/, 'Fetch'],
						[/modules\/MixedContent$/, 'MixedContent'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `export function routeXHR(u) { return 'xhr:' + u.href; }`,
							StompURL: `export default { from(u) { return { href: u.href }; } };`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Fetch: `export function reportOnly() {}`,
							MixedContent: `export default class MixedContentModule {}`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								export const defCalls = [];
								export function deferred(name) {
									return (...args) => {
										defCalls.push([name, args]);
										if (name === 'relayBeacon') return true;
										return 'handled';
									};
								}
							`,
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

test('NavigatorModule strips SW when disabled, guards protocol handlers, and softens Keyboard SecurityErrors', async () => {
	const { NavigatorModule, defCalls } = await loadNavigatorModule();
	defCalls.length = 0;

	class FakeKeyboard {
		async getLayoutMap() {
			const e = new Error('blocked');
			e.name = 'SecurityError';
			throw e;
		}
		async lock() {
			const e = new Error('blocked');
			e.name = 'SecurityError';
			throw e;
		}
	}
	class FakeNavigator {
		get serviceWorker() {
			return {};
		}
		registerProtocolHandler(scheme, url) {
			return ['native', scheme, url];
		}
	}
	const nav = new FakeNavigator();
	const global = {
		Map,
		Navigator: FakeNavigator,
		navigator: nav,
		Keyboard: FakeKeyboard,
		ServiceWorkerContainer: class {},
		ServiceWorkerRegistration: class {},
	};
	const client = {
		global,
		serviceWorkers: false,
		getModule: (cls) => (cls.name === 'ProxyModule' ? proxyModule : undefined),
	};
	new NavigatorModule(client).apply();

	// ServiceWorker globals and prototype getter removed
	assert.equal('ServiceWorkerContainer' in global, false);
	assert.equal('ServiceWorkerRegistration' in global, false);
	assert.equal('serviceWorker' in FakeNavigator.prototype, false);

	// Too few args falls back to native; valid call delegates to deferred
	assert.deepEqual(nav.registerProtocolHandler('mailto'), [
		'native',
		'mailto',
		undefined,
	]);
	assert.equal(
		nav.registerProtocolHandler('mailto', 'https://a.example/%s'),
		'handled',
	);
	assert.equal(defCalls[0][0], 'protocolHandler');

	// Keyboard SecurityErrors resolve cleanly to empty Map / undefined
	const kb = new FakeKeyboard();
	const map = await kb.getLayoutMap();
	assert.ok(map instanceof Map);
	assert.equal(map.size, 0);
	assert.equal(await kb.lock(), undefined);
});

test('NavigatorModule sendBeacon blocks mixed content, upgrades, routes, and relays uncontrolled beacons', async () => {
	const { NavigatorModule, defCalls } = await loadNavigatorModule();
	defCalls.length = 0;

	const nativeBeacons = [];
	class FakeNavigator {
		sendBeacon(url, data) {
			nativeBeacons.push([url, data]);
			return true;
		}
	}
	const nav = new FakeNavigator();
	const global = { Navigator: FakeNavigator, navigator: nav };
	let mixedVerdict = null;
	let controlled = null;
	const reported = [];
	const mixedContent = {
		verdict: () => mixedVerdict,
		report: (n) => reported.push(n),
	};
	const client = {
		global,
		serviceWorkers: true,
		baseHref: 'https://a.example/page',
		url: { href: 'https://a.example/page' },
		called: false,
		encodingParse: (s, b) => new URL(s, b),
		controlledClient: () => controlled ?? client,
		routedFetch: async () => new Response(''),
		getModule: (cls) =>
			cls.name === 'ProxyModule'
				? proxyModule
				: cls.name === 'MixedContentModule'
					? mixedContent
					: undefined,
	};
	new NavigatorModule(client).apply();

	// Blocked mixed content returns false and reports notice
	mixedVerdict = { action: 'block', notices: ['mixed'] };
	assert.equal(nav.sendBeacon('http://insecure.example/b', 'x'), false);
	assert.deepEqual(reported, [['mixed']]);
	assert.equal(nativeBeacons.length, 0);

	// Upgraded mixed content routes the upgraded URL
	mixedVerdict = {
		action: 'upgrade',
		url: new URL('https://upgraded.example/b'),
	};
	assert.equal(nav.sendBeacon('http://upgraded.example/b', 'y'), true);
	assert.deepEqual(nativeBeacons, [['xhr:https://upgraded.example/b', 'y']]);

	// Uncontrolled document relays beacon through deferred('relayBeacon')
	mixedVerdict = null;
	controlled = { id: 'ancestor-sw' };
	assert.equal(nav.sendBeacon('/log', 'z'), true);
	assert.equal(defCalls.at(-1)[0], 'relayBeacon');
});
