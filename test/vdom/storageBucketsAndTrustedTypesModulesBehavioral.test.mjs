import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as StorageBucketsModule } from './src/inject/modules/StorageBuckets.ts';
				export { default as TrustedTypesModule } from './src/inject/modules/TrustedTypes.ts';
				export { storageBucketParts } from './src/inject/storageBucketParts';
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
				name: 'buckets-tt-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/storageBucketParts$/, 'storageBucketParts'],
						[/\.\/Proxy$/, 'Proxy'],
						[/trusted$/, 'trusted'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `
								export class LazyWeakSet extends WeakSet {}
								export class LazySet extends Set {}
							`,
							storageBucketParts: `export const storageBucketParts = { methods: null };`,
							Proxy: `
								export default class ProxyModule {}
								export function memberName(fn) { return fn.name.replace(/^get /, ''); }
							`,
							trusted: `export const TRUSTED_KINDS = ['TrustedHTML', 'TrustedScript', 'TrustedScriptURL'];`,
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

test('StorageBucketsModule removes API on non-default profile and delegates open/keys/delete lazily', async () => {
	const { StorageBucketsModule, storageBucketParts } = await loadModules();

	// Non-default profile deletes storageBuckets globals
	class FakeNav {}
	FakeNav.prototype.storageBuckets = {};
	const g1 = {
		Navigator: FakeNav,
		StorageBucketManager: class {},
		StorageBucket: class {},
	};
	new StorageBucketsModule({
		profile: 'tor',
		global: g1,
		getModule: () => proxyModule,
	}).apply();
	assert.equal('storageBuckets' in FakeNav.prototype, false);
	assert.equal('StorageBucketManager' in g1, false);
	assert.equal('StorageBucket' in g1, false);

	// Default profile delegates lazily via storageBucketParts.methods
	let initCalls = 0;
	storageBucketParts.methods = () => (ctx) => {
		initCalls++;
		return {
			open: (_t, _that, args) => ctx.storageKey() + ':' + args[0],
			keys: () => ['b1'],
			delete: () => true,
			name: () => 'unscoped',
		};
	};
	class FakeManager {
		open() {
			return 'native';
		}
		keys() {
			return [];
		}
		delete() {
			return false;
		}
	}
	const mgr = new FakeManager();
	new StorageBucketsModule({
		profile: '',
		nativeKey: 'site-a',
		global: {
			Object,
			DOMException,
			TypeError,
			StorageBucketManager: FakeManager,
		},
		getModule: () => proxyModule,
	}).apply();
	assert.equal(initCalls, 0);
	assert.equal(mgr.open('cache'), 'site-a:cache');
	assert.deepEqual(mgr.keys(), ['b1']);
	assert.equal(mgr.delete('cache'), true);
	assert.equal(initCalls, 1);
});

test('TrustedTypesModule activates lazily, enforces createPolicy, and checks default policy/report/enforce sinks', async () => {
	const { TrustedTypesModule } = await loadModules();
	class FakeHTML {
		constructor(s) {
			this.s = s;
		}
		toString() {
			return this.s;
		}
	}
	class FakeScript extends FakeHTML {}
	class FakeScriptURL extends FakeHTML {}
	class FakeTT {
		isHTML(v) {
			return v instanceof FakeHTML;
		}
		isScript(v) {
			return v instanceof FakeScript;
		}
		isScriptURL(v) {
			return v instanceof FakeScriptURL;
		}
		createPolicy(name, opts) {
			return { name, opts };
		}
	}
	const tt = new FakeTT();
	const reportedPolicies = [];
	const reportedSinks = [];
	const reportedTT = [];
	let mode = 'enforce';
	const client = {
		global: {
			TypeError,
			trustedTypes: tt,
			TrustedHTML: FakeHTML,
			TrustedScript: FakeScript,
			TrustedScriptURL: FakeScriptURL,
		},
		scriptFacts: { ttActive: false },
		getModule: () => proxyModule,
		refusedTrustedPolicy: (name) =>
			name === 'bad'
				? [{ policy: { disposition: 'enforce' }, message: 'policy refused' }]
				: [],
		reportTrustedPolicy: (p, n) => reportedPolicies.push([p, n]),
		trustedTypesRequired: () => mode,
		reportTrustedTypes: (s, v) => reportedTT.push([s, v]),
		reportTrustedSink: (s, v) => reportedSinks.push([s, v]),
		trustedTypeError: (sink, type, tail) =>
			new TypeError(`${sink}:${type}${tail}`),
	};

	new TrustedTypesModule(client).apply();
	assert.equal(client.trustedCheck, undefined);

	// Activate when policy becomes untrusted
	client.scriptFacts.ttActive = true;
	client.untrusted();
	assert.equal(typeof client.trustedCheck, 'function');

	// Refused policy throws and reports
	assert.throws(() => tt.createPolicy('bad', {}), {
		name: 'TypeError',
		message: 'policy refused',
	});
	assert.equal(reportedPolicies.length, 1);

	// Trusted value passes directly
	assert.equal(
		client.trustedCheck(
			new FakeHTML('<b>ok</b>'),
			'TrustedHTML',
			'innerHTML',
			() => {},
			String,
		),
		'<b>ok</b>',
	);

	// No default policy throws and reports sink violation in enforce mode
	assert.throws(
		() =>
			client.trustedCheck(
				'<b>raw</b>',
				'TrustedHTML',
				'innerHTML',
				() => {},
				String,
			),
		{ name: 'TypeError', message: 'innerHTML:TrustedHTML.' },
	);
	assert.equal(reportedSinks.length, 1);

	// Report-only mode reports and returns converted string
	mode = 'report';
	assert.equal(
		client.trustedCheck(
			'<b>rep</b>',
			'TrustedHTML',
			'innerHTML',
			() => {},
			String,
		),
		'<b>rep</b>',
	);
	assert.equal(reportedTT.length, 1);

	// Default policy transforms HTML and must return identical string for eval
	mode = 'enforce';
	tt.createPolicy('default', {
		createHTML: (s) => 'safe:' + s,
		createScript: (s) => (s === '1+1' ? s : 'changed'),
	});
	assert.equal(
		client.trustedCheck('x', 'TrustedHTML', 'innerHTML', () => {}, String),
		'safe:x',
	);
	assert.equal(
		client.trustedCheck('1+1', 'TrustedScript', 'eval', () => {}, String),
		'1+1',
	);
	assert.throws(
		() => client.trustedCheck('2+2', 'TrustedScript', 'eval', () => {}, String),
		TypeError,
	);
});
