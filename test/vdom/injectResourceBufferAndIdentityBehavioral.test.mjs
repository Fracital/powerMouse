import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigatorIdentity() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as NavigatorIdentityModule } from './src/inject/modules/NavigatorIdentity.ts';`,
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
				name: 'stub-ni-deps',
				setup(build) {
					const stubs = new Map([
						['../Client', `export default class Client {}`],
						[
							'../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['./Proxy', `export default class ProxyModule {}`],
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

test('NavigatorIdentityModule normalizes HeadlessChrome UA and brands while keeping host OS fields intact', async () => {
	const { NavigatorIdentityModule } = await loadNavigatorIdentity();

	class FakeNavigator {
		get userAgent() {
			return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36';
		}
		get appVersion() {
			return '5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0.0.0 Safari/537.36';
		}
		get platform() {
			return 'Linux x86_64';
		}
	}
	class FakeUAData {
		get brands() {
			return [{ brand: 'HeadlessChrome', version: '131' }];
		}
		get mobile() {
			return false;
		}
		get platform() {
			return 'Linux';
		}
		async getHighEntropyValues() {
			return {
				brands: [{ brand: 'HeadlessChrome', version: '131' }],
				fullVersionList: [{ brand: 'HeadlessChrome', version: '131.0.0.0' }],
				platform: 'Linux',
			};
		}
	}

	const nav = new FakeNavigator();
	const uaData = new FakeUAData();
	const client = {
		configuredUserAgent: '',
		userAgentIdentity: null,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			navigator: nav,
			Navigator: FakeNavigator,
			NavigatorUAData: FakeUAData,
		},
	};

	new NavigatorIdentityModule(client).apply();
	assert.equal(nav.userAgent.includes('HeadlessChrome'), false);
	assert.equal(nav.userAgent.includes('Chrome/131.0.0.0'), true);
	assert.equal(nav.appVersion.includes('HeadlessChrome'), false);
	assert.equal(nav.platform, 'Linux x86_64');
	assert.deepEqual(uaData.brands, [{ brand: 'Google Chrome', version: '131' }]);
	const hev = await uaData.getHighEntropyValues(['fullVersionList']);
	assert.deepEqual(hev.fullVersionList, [
		{ brand: 'Google Chrome', version: '131.0.0.0' },
	]);
	assert.equal(hev.platform, 'Linux');
});

test('NavigatorIdentityModule applies configured desktop userAgentIdentity', async () => {
	const { NavigatorIdentityModule } = await loadNavigatorIdentity();
	const configured =
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.117 Safari/537.36';

	class FakeNavigator {
		get userAgent() {
			return 'old-ua';
		}
		get appVersion() {
			return 'old-av';
		}
		get platform() {
			return 'Linux x86_64';
		}
	}
	const nav = new FakeNavigator();
	const client = {
		configuredUserAgent: configured,
		userAgentIdentity: null,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			navigator: nav,
			Navigator: FakeNavigator,
		},
	};

	new NavigatorIdentityModule(client).apply();
	assert.equal(nav.userAgent, configured);
	assert.equal(nav.platform, client.userAgentIdentity.platform);
	assert.ok(client.userAgentIdentity);
	assert.equal(client.userAgentIdentity.uaPlatform, 'Linux');
});
