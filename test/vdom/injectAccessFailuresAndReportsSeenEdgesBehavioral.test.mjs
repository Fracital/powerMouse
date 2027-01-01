import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadBundle(entryRel, stubs = {}) {
	const entry = path.join(ROOT, entryRel);
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (args.path in stubs) {
							return { path: args.path, namespace: 'stub' };
						}
						return undefined;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/accessFailures.ts formats callee, iterate, and coerce errors with fallbacks', async () => {
	const { accessFailures } = await loadBundle('src/inject/accessFailures.ts', {
		'./errorMessages': `
			export function messageOf(err) {
				return err instanceof Error ? err.message : String(err);
			}
		`,
		'./rewriter': `
			export function printExpression(partial, part) {
				const map = JSON.parse(partial);
				return Object.hasOwn(map, part) ? map[part] : null;
			}
		`,
	});

	const messages = {
		client: { names: { access: '$s$a' } },
		printed: new Map(),
		templates: new Map(),
		error: (msg) => new TypeError(msg),
	};

	// callee: normal call and construct
	const callErr = accessFailures.callee(
		messages,
		false,
		new TypeError('fallback call'),
		JSON.stringify({ callee: 'obj.run', spread: '0' }),
	);
	assert.equal(callErr.message, 'obj.run is not a function');

	const newErr = accessFailures.callee(
		messages,
		true,
		new TypeError('fallback new'),
		JSON.stringify({ callee: 'obj.Ctor', spread: '0' }),
	);
	assert.equal(newErr.message, 'obj.Ctor is not a constructor');

	// callee: spread fallback returns thrown message directly
	const spreadErr = accessFailures.callee(
		messages,
		false,
		new TypeError('spread thrown'),
		JSON.stringify({ callee: 'obj.run', spread: '1' }),
	);
	assert.equal(spreadErr.message, 'spread thrown');

	// iterate: null type returns null
	assert.equal(
		accessFailures.iterate(messages, 42, 'of', JSON.stringify({ type: null })),
		null,
	);

	// iterate: CallExpression names callee
	const callIter = accessFailures.iterate(
		messages,
		42,
		'of',
		JSON.stringify({ type: 'CallExpression', callee: 'getItems' }),
	);
	assert.match(callIter.message, /getItems/);
	assert.match(callIter.message, /not iterable/);

	// iterate: bare identifier uses bare probe
	const bareIter = accessFailures.iterate(
		messages,
		42,
		'array',
		JSON.stringify({ type: 'Identifier', value: 'items' }),
	);
	assert.match(bareIter.message, /items/);

	// iterate: member expression uses value probe
	const memIter = accessFailures.iterate(
		messages,
		null,
		'spread',
		JSON.stringify({ type: 'MemberExpression', value: 'obj.list' }),
	);
	assert.match(memIter.message, /obj\.list/);

	// coerce: null init/key returns null
	assert.equal(
		accessFailures.coerce(
			messages,
			null,
			JSON.stringify({ key: 'a', init: null }),
		),
		null,
	);

	// coerce: regular destructure
	const destruct = accessFailures.coerce(
		messages,
		null,
		JSON.stringify({ key: 'foo', init: 'obj.data' }),
	);
	assert.match(destruct.message, /foo/);
	assert.match(destruct.message, /obj\.data/);

	// coerce: parameter destructure (<access>a<digits>)
	const paramDestruct = accessFailures.coerce(
		messages,
		null,
		JSON.stringify({ key: 'bar', init: '$s$aa0' }),
	);
	assert.match(paramDestruct.message, /bar/);
	assert.match(paramDestruct.message, /null/);

	// coerce: empty pattern
	const emptyDestruct = accessFailures.coerce(
		messages,
		undefined,
		JSON.stringify({ key: '', init: 'obj.empty' }),
	);
	assert.match(emptyDestruct.message, /obj\.empty/);
});

test('src/inject/reportsSeen.ts filters own reports, unroutes URLs, and buffers made csp-violation reports', async () => {
	const { reportsSeen, madeReport, observerCalls } = await loadBundle(
		'src/inject/reportsSeen.ts',
		{
			'./modules/Unroute': `
				export function unrouteURL(_client, url) {
					if (typeof url === 'string' && url.startsWith('https://proxy.test/r/')) {
						return 'https://origin.test/' + url.slice('https://proxy.test/r/'.length);
					}
					return null;
				}
			`,
			'./ownCollections': `
				export const LazyWeakMap = WeakMap;
				export const LazyWeakSet = WeakSet;
			`,
			'./reportParts': `
				export const reportParts = {};
			`,
		},
	);

	const proxyModule = {
		wrapFunction: (_native, fn) =>
			function (...args) {
				return fn(_native, this, args);
			},
	};
	const view = {
		client: {
			pagePolicyText: (p) => p.replace('proxy.test', 'origin.test'),
		},
		proxyModule,
		hooked: new WeakSet(),
		synchronousSite: () => undefined,
		firstSite: () => ({
			filename: 'https://origin.test/app.js',
			lineno: 12,
			colno: 4,
		}),
	};

	class FakeBody {
		constructor(fields) {
			Object.assign(this, fields);
		}
		get id() {
			return this._id;
		}
		get sourceFile() {
			return this._sourceFile;
		}
		get lineNumber() {
			return this._lineNumber;
		}
		get columnNumber() {
			return this._columnNumber;
		}
		get blockedURL() {
			return this._blockedURL;
		}
		get originalPolicy() {
			return this._originalPolicy;
		}
		toJSON() {
			return {
				id: this._id,
				sourceFile: this._sourceFile,
				lineNumber: this._lineNumber,
				columnNumber: this._columnNumber,
				blockedURL: this._blockedURL,
				originalPolicy: this._originalPolicy,
			};
		}
	}

	class FakeReport {
		constructor(type, url, body) {
			this._type = type;
			this._url = url;
			this._body = body;
		}
		get type() {
			return this._type;
		}
		get url() {
			return this._url;
		}
		get body() {
			return this._body;
		}
		toJSON() {
			return {
				type: this._type,
				url: this._url,
				body: this._body.toJSON(),
			};
		}
	}

	const ownSyncReport = new FakeReport(
		'deprecation',
		'https://proxy.test/r/page',
		new FakeBody({
			_id: 'XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload',
			_sourceFile: 'https://proxy.test/inject.js',
			_lineNumber: 1,
			_columnNumber: 1,
		}),
	);
	const pageReport = new FakeReport(
		'csp-violation',
		'https://proxy.test/r/doc',
		new FakeBody({
			_id: 'csp',
			_sourceFile: 'https://proxy.test/inject.js',
			_lineNumber: 99,
			_columnNumber: 99,
			_blockedURL: 'https://proxy.test/r/blocked.js',
			_originalPolicy: "default-src 'self' https://proxy.test",
		}),
	);

	const out = reportsSeen(view, [ownSyncReport, pageReport]);
	assert.equal(out.length, 1);
	assert.equal(out[0].url, 'https://origin.test/doc');
	assert.equal(out[0].body.sourceFile, 'https://origin.test/app.js');
	assert.equal(out[0].body.lineNumber, 12);
	assert.equal(out[0].body.columnNumber, 4);
	assert.equal(out[0].body.blockedURL, 'https://origin.test/blocked.js');
	assert.equal(
		out[0].body.originalPolicy,
		"default-src 'self' https://origin.test",
	);

	const json = out[0].toJSON();
	assert.equal(json.url, 'https://origin.test/doc');
	assert.equal(json.body.sourceFile, 'https://origin.test/app.js');
	assert.equal(json.body.blockedURL, 'https://origin.test/blocked.js');

	// madeReport + observerCalls buffering, type filter, and disconnect
	class FakeCSPBody {
		get sourceFile() {
			return null;
		}
		get lineNumber() {
			return null;
		}
		get columnNumber() {
			return null;
		}
		get documentURL() {
			return '';
		}
		get referrer() {
			return '';
		}
		get blockedURL() {
			return '';
		}
		get effectiveDirective() {
			return '';
		}
		get originalPolicy() {
			return '';
		}
		get sample() {
			return '';
		}
		get disposition() {
			return '';
		}
		get statusCode() {
			return 0;
		}
		toJSON() {
			return {};
		}
	}
	const fakeGlobal = {
		Event: class {
			get type() {
				return '';
			}
		},
		Response: class {
			get url() {
				return '';
			}
			get body() {
				return null;
			}
		},
		CSPViolationReportBody: FakeCSPBody,
	};
	const timers = [];
	const made = { buffer: [], observing: [], observers: new WeakMap() };
	const delivered = [];
	class FakeObserver {
		constructor(cb) {
			this.cb = cb;
		}
	}
	const obs = observerCalls.construct(
		made,
		(x) => x,
		FakeObserver,
		[
			(list) => delivered.push(...list),
			{ types: ['csp-violation'], buffered: true },
		],
		FakeObserver,
	);
	const state = made.observers.get(obs);
	observerCalls.observed(made, 'observe', obs, state);

	madeReport.report(
		fakeGlobal,
		proxyModule,
		made,
		{
			sourceFile: 'https://origin.test/app.js',
			lineNumber: 7,
			columnNumber: 3,
			documentURL: 'https://origin.test/',
			referrer: '',
			blockedURL: 'inline',
			effectiveDirective: 'script-src-elem',
			originalPolicy: "script-src 'none'",
			sample: '',
			disposition: 'enforce',
			statusCode: 200,
		},
		(fn) => timers.push(fn),
	);
	assert.equal(made.buffer.length, 1);
	assert.equal(timers.length, 1);
	timers.shift()();
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0].type, 'csp-violation');
	assert.equal(delivered[0].url, 'https://origin.test/');
	assert.equal(delivered[0].body.effectiveDirective, 'script-src-elem');
	const madeJson = delivered[0].toJSON();
	assert.equal(madeJson.type, 'csp-violation');
	assert.equal(madeJson.body.statusCode, 200);

	observerCalls.observed(made, 'disconnect', obs, state);
	assert.equal(made.observing.length, 0);
});
