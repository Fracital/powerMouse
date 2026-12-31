import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					reportsSeen,
					observerCalls,
				} from './src/inject/reportsSeen.ts';
				export { reportParts } from './src/inject/reportParts.ts';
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
				name: 'reports-seen-stubs',
				setup(build) {
					const stubs = [
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/reportParts(\.ts)?$/, 'reportParts'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Unroute: `
								export function unrouteURL(_client, url) {
									if (url.startsWith('https://proxy.test/stomp/inject')) return null;
									if (url.startsWith('https://proxy.test/stomp/tab1/')) {
										return 'https://example.test/' + url.slice('https://proxy.test/stomp/tab1/'.length);
									}
									return url;
								}
							`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							reportParts: `export const reportParts = { made: null };`,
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

test('reportsSeen filters inject sync-XHR reports, hooks prototypes to unroute URLs, and rewrites toJSON', async () => {
	const { reportsSeen } = await loadModule();

	class FakeBody {
		constructor(data) {
			Object.assign(this, data);
		}
		get id() {
			return this._id;
		}
		get sourceFile() {
			return this._sourceFile;
		}
		get documentURL() {
			return this._documentURL;
		}
		get blockedURL() {
			return this._blockedURL;
		}
		get referrer() {
			return this._referrer;
		}
		get originalPolicy() {
			return this._originalPolicy;
		}
		get lineNumber() {
			return this._lineNumber;
		}
		get columnNumber() {
			return this._columnNumber;
		}
		toJSON() {
			return {
				id: this._id,
				sourceFile: this._sourceFile,
				documentURL: this._documentURL,
				blockedURL: this._blockedURL,
				referrer: this._referrer,
				originalPolicy: this._originalPolicy,
				lineNumber: this._lineNumber,
				columnNumber: this._columnNumber,
			};
		}
	}
	class FakeReport {
		constructor(type, url, body) {
			this.type = type;
			this._url = url;
			this.body = body;
		}
		get url() {
			return this._url;
		}
		toJSON() {
			return {
				type: this.type,
				url: this._url,
				body: this.body?.toJSON(),
			};
		}
	}

	let syncSite = undefined;
	const view = {
		client: {
			pagePolicyText: (p) => (p.startsWith('page:') ? p : `page:${p}`),
		},
		proxyModule,
		hooked: new WeakSet(),
		synchronousSite: () => syncSite,
		firstSite: () => ({
			filename: 'https://example.test/page.js',
			lineno: 7,
			colno: 3,
		}),
	};

	// Non-array passes through unchanged
	assert.equal(reportsSeen(view, null), null);

	const injectSyncReport = new FakeReport(
		'deprecation',
		'https://proxy.test/stomp/tab1/doc',
		new FakeBody({
			_id: 'XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload',
			_sourceFile: 'https://proxy.test/stomp/injectDocument.js',
			_lineNumber: 99,
			_columnNumber: 1,
		}),
	);
	const cspReport = new FakeReport(
		'csp-violation',
		'https://proxy.test/stomp/tab1/doc',
		new FakeBody({
			_sourceFile: 'https://proxy.test/stomp/tab1/app.js',
			_documentURL: 'https://proxy.test/stomp/tab1/doc',
			_blockedURL: 'https://proxy.test/stomp/tab1/evil.js',
			_referrer: 'https://proxy.test/stomp/tab1/ref',
			_originalPolicy: "script-src 'self'",
			_lineNumber: 12,
			_columnNumber: 4,
		}),
	);

	// Without synchronousSite, inject's own sync-XHR deprecation report is dropped
	const filtered = reportsSeen(view, [injectSyncReport, cspReport]);
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0], cspReport);
	assert.equal(cspReport.url, 'https://example.test/doc');
	assert.equal(cspReport.body.sourceFile, 'https://example.test/app.js');
	assert.equal(cspReport.body.documentURL, 'https://example.test/doc');
	assert.equal(cspReport.body.blockedURL, 'https://example.test/evil.js');
	assert.equal(cspReport.body.referrer, 'https://example.test/ref');
	assert.equal(cspReport.body.originalPolicy, "page:script-src 'self'");

	const json = cspReport.toJSON();
	assert.equal(json.url, 'https://example.test/doc');
	assert.equal(json.body.sourceFile, 'https://example.test/app.js');
	assert.equal(json.body.originalPolicy, "page:script-src 'self'");

	// With synchronousSite set, the deprecation report is kept and placed at syncSite
	syncSite = { filename: 'https://example.test/xhr.js', lineno: 22, colno: 5 };
	const kept = reportsSeen(view, [injectSyncReport]);
	assert.equal(kept.length, 1);
	assert.equal(kept[0].body.sourceFile, 'https://example.test/xhr.js');
	assert.equal(kept[0].body.lineNumber, 22);
	assert.equal(kept[0].body.columnNumber, 5);
});

test('observerCalls suppresses empty filtered callbacks and tracks observe/disconnect/buffered', async () => {
	const { observerCalls, reportParts } = await loadModule();

	const bufferedCalls = [];
	reportParts.made = () => ({
		buffered: (made, obs, entry) => {
			bufferedCalls.push({ made, obs, entry });
		},
	});

	class NativeObserver {
		constructor(cb, opts) {
			this.cb = cb;
			this.opts = opts;
		}
	}

	const made = {
		observers: new WeakMap(),
		observing: [],
		buffer: [{ type: 'csp-violation', report: {} }],
	};

	const received = [];
	const seen = (list) => list.filter((x) => !x.drop);
	const obs = observerCalls.construct(
		made,
		seen,
		NativeObserver,
		[
			(list) => received.push(list),
			{ types: ['csp-violation', 42], buffered: true },
		],
		NativeObserver,
	);

	// All dropped: callback is suppressed
	obs.cb([{ drop: true }]);
	assert.equal(received.length, 0);

	// Mixed list: only kept items reach callback
	obs.cb([{ drop: true }, { id: 1 }]);
	assert.deepEqual(received, [[{ id: 1 }]]);

	const meta = made.observers.get(obs);
	assert.deepEqual(meta.types, ['csp-violation']);
	assert.equal(meta.buffered, true);

	// observe() adds once and triggers buffered flush once
	observerCalls.observed(made, 'observe', obs, meta);
	observerCalls.observed(made, 'observe', obs, meta);
	assert.equal(made.observing.length, 1);
	assert.equal(meta.buffered, false);
	assert.equal(bufferedCalls.length, 1);

	// disconnect() removes observer
	observerCalls.observed(made, 'disconnect', obs, meta);
	assert.equal(made.observing.length, 0);
});
