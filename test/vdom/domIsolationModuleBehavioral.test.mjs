import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIsolationModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as IsolationModule } from './src/inject/dom/modules/Isolation.ts';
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
				name: 'isolation-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								export function deferred(name) {
									if (name === 'measuredMemory') {
										return () => (m) => ({ bytes: m.bytes - 10, filtered: true });
									}
									throw new Error('unexpected deferred: ' + name);
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.IsolationModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('IsolationModule is a no-op when host is not isolated', async () => {
	const IsolationModule = await loadIsolationModule();
	let hid = 0;
	new IsolationModule({
		hostIsolated: false,
		hideSharedArrayBuffer: () => hid++,
		global: {},
		getModule: () => proxyModule,
	}).apply();
	assert.equal(hid, 0);
});

test('IsolationModule hides SAB, filters measuredMemory, and patches only document.featurePolicy', async () => {
	const IsolationModule = await loadIsolationModule();

	class FakeFeaturePolicy {
		constructor(allowed) {
			this._allowed = allowed;
		}
		features() {
			return ['camera', 'cross-origin-isolated', 'geolocation'];
		}
		allowsFeature(name) {
			return name === 'camera' ? true : this._allowed;
		}
		getAllowlistForFeature(name) {
			return name === 'cross-origin-isolated' ? [] : ['https://native.example'];
		}
		allowedFeatures() {
			return this._allowed
				? ['camera', 'cross-origin-isolated', 'geolocation']
				: ['camera', 'geolocation'];
		}
	}
	const docPolicy = new FakeFeaturePolicy(false);
	const otherPolicy = new FakeFeaturePolicy(false);
	class FakeDocument {
		get featurePolicy() {
			return docPolicy;
		}
	}
	class FakePerformance {
		async measureUserAgentSpecificMemory() {
			return { bytes: 100 };
		}
	}
	let hid = 0;
	const client = {
		hostIsolated: true,
		isolationFacts: 'p',
		url: { url: new URL('https://a.example/page') },
		hideSharedArrayBuffer: () => hid++,
		global: {
			Promise,
			Document: FakeDocument,
			document: new FakeDocument(),
			FeaturePolicy: FakeFeaturePolicy,
			Performance: FakePerformance,
		},
		getModule: () => proxyModule,
	};

	new IsolationModule(client).apply();
	assert.equal(hid, 1);

	// measureUserAgentSpecificMemory filters result via deferred part
	const measured = await new FakePerformance().measureUserAgentSpecificMemory();
	assert.deepEqual(measured, { bytes: 90, filtered: true });

	// document.featurePolicy reports cross-origin-isolated allowed in native order
	assert.equal(docPolicy.allowsFeature('cross-origin-isolated'), true);
	assert.equal(
		docPolicy.allowsFeature('cross-origin-isolated', 'https://a.example'),
		true,
	);
	assert.equal(
		docPolicy.allowsFeature('cross-origin-isolated', 'https://other.example'),
		false,
	);
	assert.deepEqual(docPolicy.getAllowlistForFeature('cross-origin-isolated'), [
		'https://a.example',
	]);
	assert.deepEqual(docPolicy.allowedFeatures(), [
		'camera',
		'cross-origin-isolated',
		'geolocation',
	]);

	// Other policy instances stay untouched
	assert.equal(otherPolicy.allowsFeature('cross-origin-isolated'), false);
	assert.deepEqual(
		otherPolicy.getAllowlistForFeature('cross-origin-isolated'),
		[],
	);

	// Without 'p' fact, feature is disallowed and omitted from allowedFeatures
	client.isolationFacts = '';
	assert.equal(docPolicy.allowsFeature('cross-origin-isolated'), false);
	assert.deepEqual(
		docPolicy.getAllowlistForFeature('cross-origin-isolated'),
		[],
	);
	assert.deepEqual(docPolicy.allowedFeatures(), ['camera', 'geolocation']);
});
