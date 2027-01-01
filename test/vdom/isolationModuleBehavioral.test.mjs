import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIsolationModule() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/modules/Isolation.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/deferred$/ }, () => ({
						path: 'deferred-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^deferred-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const deferred = (name) => (client) => {
								if (client.failDeferred) throw new Error('no-deferred');
								return (val) => ({ name, wrapped: val });
							};
						`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeFixture({
	hostIsolated = true,
	isolationFacts = 'p',
	nativeAllowed = ['camera', 'microphone'],
	failDeferred = false,
} = {}) {
	let hiddenSAB = 0;
	const docPolicy = { id: 'doc-policy' };
	const iframePolicy = { id: 'iframe-policy' };

	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'featurePolicy', {
		configurable: true,
		get() {
			return docPolicy;
		},
	});
	class FakeFeaturePolicy {
		features() {
			return ['camera', 'cross-origin-isolated', 'microphone'];
		}
		allowsFeature(feature) {
			return feature === 'camera';
		}
		getAllowlistForFeature(feature) {
			return feature === 'camera' ? ['https://cam.example'] : [];
		}
		allowedFeatures() {
			return nativeAllowed.slice();
		}
	}
	class FakePerformance {
		measureUserAgentSpecificMemory() {
			return Promise.resolve({ bytes: 1234 });
		}
	}
	const proxyModule = {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
	const global = {
		Document: FakeDocument,
		document: new FakeDocument(),
		FeaturePolicy: FakeFeaturePolicy,
		Performance: FakePerformance,
		Promise,
	};
	const client = {
		hostIsolated,
		isolationFacts,
		failDeferred,
		url: { url: { origin: 'https://app.example' } },
		global,
		getModule: () => proxyModule,
		hideSharedArrayBuffer() {
			hiddenSAB++;
		},
	};
	return {
		client,
		global,
		docPolicy,
		iframePolicy,
		getHiddenSAB: () => hiddenSAB,
	};
}

test('IsolationModule is a no-op when hostIsolated is false', async () => {
	const { default: IsolationModule } = await loadIsolationModule();
	const fx = makeFixture({ hostIsolated: false });
	const origMeasure =
		fx.global.Performance.prototype.measureUserAgentSpecificMemory;
	const origAllows = fx.global.FeaturePolicy.prototype.allowsFeature;

	new IsolationModule(fx.client).apply();
	assert.equal(fx.getHiddenSAB(), 0);
	assert.equal(
		fx.global.Performance.prototype.measureUserAgentSpecificMemory,
		origMeasure,
	);
	assert.equal(fx.global.FeaturePolicy.prototype.allowsFeature, origAllows);
});

test('IsolationModule patches FeaturePolicy and measureUserAgentSpecificMemory when hostIsolated is true', async () => {
	const { default: IsolationModule } = await loadIsolationModule();
	const fx = makeFixture({ hostIsolated: true, isolationFacts: 'p' });
	new IsolationModule(fx.client).apply();
	assert.equal(fx.getHiddenSAB(), 1);

	const allows = fx.global.FeaturePolicy.prototype.allowsFeature;
	const list = fx.global.FeaturePolicy.prototype.getAllowlistForFeature;
	const allowed = fx.global.FeaturePolicy.prototype.allowedFeatures;

	// Document policy gets cross-origin-isolated overrides.
	assert.equal(allows.call(fx.docPolicy, 'cross-origin-isolated'), true);
	assert.equal(
		allows.call(fx.docPolicy, 'cross-origin-isolated', 'https://app.example'),
		true,
	);
	assert.equal(
		allows.call(fx.docPolicy, 'cross-origin-isolated', 'https://other.example'),
		false,
	);
	assert.deepEqual(list.call(fx.docPolicy, 'cross-origin-isolated'), [
		'https://app.example',
	]);
	// Inserted in native features() order between camera and microphone.
	assert.deepEqual(allowed.call(fx.docPolicy), [
		'camera',
		'cross-origin-isolated',
		'microphone',
	]);

	// Other features and iframe policies stay native.
	assert.equal(allows.call(fx.docPolicy, 'camera'), true);
	assert.deepEqual(list.call(fx.docPolicy, 'camera'), ['https://cam.example']);
	assert.equal(allows.call(fx.iframePolicy, 'cross-origin-isolated'), false);
	assert.deepEqual(allowed.call(fx.iframePolicy), ['camera', 'microphone']);

	// Flipping isolationFacts off removes cross-origin-isolated.
	const fxOff = makeFixture({
		hostIsolated: true,
		isolationFacts: '',
		nativeAllowed: ['camera', 'cross-origin-isolated', 'microphone'],
	});
	new IsolationModule(fxOff.client).apply();
	assert.equal(
		fxOff.global.FeaturePolicy.prototype.allowsFeature.call(
			fxOff.docPolicy,
			'cross-origin-isolated',
		),
		false,
	);
	assert.deepEqual(
		fxOff.global.FeaturePolicy.prototype.getAllowlistForFeature.call(
			fxOff.docPolicy,
			'cross-origin-isolated',
		),
		[],
	);
	assert.deepEqual(
		fxOff.global.FeaturePolicy.prototype.allowedFeatures.call(fxOff.docPolicy),
		['camera', 'microphone'],
	);

	// measureUserAgentSpecificMemory transforms via deferred('measuredMemory').
	const perf = new fx.global.Performance();
	assert.deepEqual(await perf.measureUserAgentSpecificMemory(), {
		name: 'measuredMemory',
		wrapped: { bytes: 1234 },
	});

	// Without the deferred part, the promise rejects cleanly.
	fx.client.failDeferred = true;
	await assert.rejects(
		() => perf.measureUserAgentSpecificMemory(),
		/no-deferred/,
	);
});
