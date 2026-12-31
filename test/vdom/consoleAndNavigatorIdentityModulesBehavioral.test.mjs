import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ConsoleModule } from './src/inject/modules/Console.ts';
				export { default as NavigatorIdentityModule } from './src/inject/modules/NavigatorIdentity.ts';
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
				name: 'console-navid-stubs',
				setup(build) {
					const stubs = [
						[/userAgent$/, 'userAgent'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							userAgent: `
								export function normalizeHeadlessBrand(b) {
									return b === 'HeadlessChrome' ? 'Google Chrome' : b;
								}
								export function normalizeHeadlessUA(ua) {
									return ua.replace('HeadlessChrome/', 'Chrome/');
								}
								export function userAgentIdentity(cfg) {
									return {
										userAgent: cfg,
										appVersion: '5.0 custom',
										platform: 'CustomOS',
										mobile: true,
										uaPlatform: 'Android',
										architecture: 'arm',
										bitness: '64',
										formFactors: ['Mobile'],
										brands: [{ brand: 'Chromium', version: '130' }],
										fullVersionList: [{ brand: 'Chromium', version: '130.0.0.0' }],
										model: 'Pixel',
										platformVersion: '15.0',
										fullVersion: '130.0.0.0',
										wow64: false,
									};
								}
							`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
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

test('ConsoleModule turns console.clear() into a no-op', async () => {
	const { ConsoleModule } = await loadModules();
	let cleared = 0;
	const con = {
		clear() {
			cleared++;
			return 'cleared';
		},
		log() {
			return 'logged';
		},
	};
	new ConsoleModule({
		global: { console: con },
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	}).apply();
	assert.equal(con.clear(), undefined);
	assert.equal(cleared, 0);
	assert.equal(con.log(), 'logged');
});

test('NavigatorIdentityModule applies configured identity and normalizes HeadlessChrome', async () => {
	const { NavigatorIdentityModule } = await loadModules();

	function makeNav(ua) {
		class FakeNavigator {}
		Object.defineProperties(FakeNavigator.prototype, {
			userAgent: { configurable: true, get: () => ua },
			appVersion: { configurable: true, get: () => '5.0 ' + ua },
			platform: { configurable: true, get: () => 'Linux x86_64' },
		});
		class FakeUAData {
			async getHighEntropyValues() {
				return {
					brands: [{ brand: 'HeadlessChrome', version: '130' }],
					fullVersionList: [{ brand: 'HeadlessChrome', version: '130.0' }],
					mobile: false,
					platform: 'Linux',
					architecture: 'x86',
					bitness: '64',
					formFactors: ['Desktop'],
					model: '',
					platformVersion: '6.0',
					uaFullVersion: '130.0',
					wow64: false,
				};
			}
			toJSON() {
				return {
					brands: [{ brand: 'HeadlessChrome', version: '130' }],
					mobile: false,
					platform: 'Linux',
				};
			}
		}
		Object.defineProperties(FakeUAData.prototype, {
			mobile: { configurable: true, get: () => false },
			platform: { configurable: true, get: () => 'Linux' },
			brands: {
				configurable: true,
				get: () => [{ brand: 'HeadlessChrome', version: '130' }],
			},
		});
		const nav = new FakeNavigator();
		const uaData = new FakeUAData();
		return { FakeNavigator, FakeUAData, nav, uaData };
	}

	// Configured identity overrides Navigator and NavigatorUAData
	const h1 = makeNav('OriginalUA');
	const client1 = {
		configuredUserAgent: 'CustomUA/1.0',
		global: {
			Navigator: h1.FakeNavigator,
			NavigatorUAData: h1.FakeUAData,
			navigator: h1.nav,
		},
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};
	new NavigatorIdentityModule(client1).apply();
	assert.equal(h1.nav.userAgent, 'CustomUA/1.0');
	assert.equal(h1.nav.appVersion, '5.0 custom');
	assert.equal(h1.nav.platform, 'CustomOS');
	assert.equal(h1.uaData.mobile, true);
	assert.equal(h1.uaData.platform, 'Android');
	assert.deepEqual(h1.uaData.brands, [{ brand: 'Chromium', version: '130' }]);
	const hev1 = await h1.uaData.getHighEntropyValues(['model']);
	assert.equal(hev1.model, 'Pixel');
	assert.equal(hev1.platform, 'Android');
	assert.equal(h1.uaData.toJSON().platform, 'Android');

	// HeadlessChrome normalization leaves platform intact and swaps only brand/UA token
	const h2 = makeNav('Mozilla/5.0 HeadlessChrome/130.0');
	new NavigatorIdentityModule({
		configuredUserAgent: '',
		global: {
			Navigator: h2.FakeNavigator,
			NavigatorUAData: h2.FakeUAData,
			navigator: h2.nav,
		},
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	}).apply();
	assert.equal(h2.nav.userAgent, 'Mozilla/5.0 Chrome/130.0');
	assert.equal(h2.nav.platform, 'Linux x86_64');
	assert.deepEqual(h2.uaData.brands, [
		{ brand: 'Google Chrome', version: '130' },
	]);
	const hev2 = await h2.uaData.getHighEntropyValues(['brands']);
	assert.equal(hev2.brands[0].brand, 'Google Chrome');
	assert.equal(hev2.platform, 'Linux');
});
