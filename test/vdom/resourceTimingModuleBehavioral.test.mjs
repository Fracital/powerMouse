import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	class PerformanceServerTiming {
		get name() {
			return this._name;
		}
		get duration() {
			return this._duration ?? 0;
		}
		get description() {
			return this._description ?? '';
		}
		toJSON() {
			return {
				name: this.name,
				duration: this.duration,
				description: this.description,
			};
		}
	}
	class PerformanceEntry {
		get name() {
			return this._name;
		}
		get entryType() {
			return this._entryType ?? 'resource';
		}
		get startTime() {
			return this._startTime ?? 0;
		}
	}
	class PerformanceResourceTiming extends PerformanceEntry {
		get workerStart() {
			return this._workerStart ?? 10;
		}
		get fetchStart() {
			return this._fetchStart ?? 15;
		}
		get redirectStart() {
			return this._redirectStart ?? 0;
		}
		get redirectEnd() {
			return this._redirectEnd ?? 0;
		}
		get domainLookupStart() {
			return this._domainLookupStart ?? 20;
		}
		get domainLookupEnd() {
			return this._domainLookupEnd ?? 25;
		}
		get connectStart() {
			return this._connectStart ?? 25;
		}
		get connectEnd() {
			return this._connectEnd ?? 35;
		}
		get secureConnectionStart() {
			return this._secureConnectionStart ?? 30;
		}
		get requestStart() {
			return this._requestStart ?? 40;
		}
		get firstInterimResponseStart() {
			return this._firstInterimResponseStart ?? 45;
		}
		get finalResponseHeadersStart() {
			return this._finalResponseHeadersStart ?? 0;
		}
		get responseStart() {
			return this._responseStart ?? 50;
		}
		get responseEnd() {
			return this._responseEnd ?? 60;
		}
		get transferSize() {
			return this._transferSize ?? 0;
		}
		get encodedBodySize() {
			return this._encodedBodySize ?? 1234;
		}
		get decodedBodySize() {
			return this._decodedBodySize ?? 2345;
		}
		get nextHopProtocol() {
			return this._nextHopProtocol ?? '';
		}
		get deliveryType() {
			return this._deliveryType ?? 'cache-storage';
		}
		get contentEncoding() {
			return this._contentEncoding ?? '';
		}
		get initiatorType() {
			return this._initiatorType ?? 'fetch';
		}
		get responseStatus() {
			return this._responseStatus ?? 200;
		}
		get contentType() {
			return this._contentType ?? 'application/json';
		}
		get serverTiming() {
			return this._serverTiming ?? [];
		}
		toJSON() {
			return {
				name: this.name,
				startTime: this.startTime,
				fetchStart: this.fetchStart,
				transferSize: this.transferSize,
				encodedBodySize: this.encodedBodySize,
				decodedBodySize: this.decodedBodySize,
				nextHopProtocol: this.nextHopProtocol,
				deliveryType: this.deliveryType,
				workerStart: this.workerStart,
				responseStatus: this.responseStatus,
				contentType: this.contentType,
				initiatorType: this.initiatorType,
				serverTiming: this.serverTiming,
			};
		}
	}
	class PerformanceNavigationTiming extends PerformanceResourceTiming {
		get entryType() {
			return 'navigation';
		}
		get redirectCount() {
			return this._redirectCount ?? 0;
		}
	}

	// Install on globalThis before importing so top-level captures see them
	globalThis.PerformanceServerTiming = PerformanceServerTiming;
	globalThis.PerformanceEntry = PerformanceEntry;
	globalThis.PerformanceResourceTiming = PerformanceResourceTiming;
	globalThis.PerformanceNavigationTiming = PerformanceNavigationTiming;

	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as ResourceTimingModule,
					hasProxyMetric,
				} from './src/inject/modules/ResourceTiming.ts';
				export {
					TAO_MARKER,
					CORS_MARKER,
					TIMING_DENIED_MARKER,
					HOPS_MARKER,
					XHR_MARKER,
					ENCODING_MARKER,
				} from './src/transport/messages.ts';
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
				name: 'rt-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/\.\/Proxy$/, 'Proxy'],
						[/\.\/Unroute$/, 'Unroute'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `
								export class LazyMap extends Map {}
								export class LazySet extends Set {}
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							Proxy: `
								export default class ProxyModule {}
								export function memberName(fn) { return fn.name.replace(/^get /, ''); }
							`,
							Unroute: `
								export default class UnrouteModule {}
								export function unrouteURL(_c, url) { return url; }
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
	return {
		...mod,
		PerformanceServerTiming,
		PerformanceEntry,
		PerformanceResourceTiming,
		PerformanceNavigationTiming,
	};
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('ResourceTimingModule gates cross-origin timings, hides proxy metrics, rewrites XHR/redirects, and updates toJSON', async () => {
	const {
		ResourceTimingModule,
		hasProxyMetric,
		TAO_MARKER,
		CORS_MARKER,
		TIMING_DENIED_MARKER,
		HOPS_MARKER,
		XHR_MARKER,
		ENCODING_MARKER,
		PerformanceServerTiming,
		PerformanceEntry,
		PerformanceResourceTiming,
		PerformanceNavigationTiming,
	} = await loadModule();

	const metric = (name, duration = 0, description = '') =>
		Object.assign(new PerformanceServerTiming(), {
			_name: name,
			_duration: duration,
			_description: description,
		});

	const g = {
		PerformanceServerTiming,
		PerformanceEntry,
		PerformanceResourceTiming,
		PerformanceNavigationTiming,
		Performance: { prototype: { getEntriesByType: () => [] } },
		performance: {},
	};
	const client = {
		isDOM: false,
		opaqueRequests: false,
		url: { url: new URL('https://app.example.test/') },
		global: g,
		onServiceWorkerMessage() {},
		getModule: () => proxyModule,
	};
	new ResourceTimingModule(client).apply();

	// 1. Cross-origin without TAO/CORS is restricted
	const restricted = Object.assign(new PerformanceResourceTiming(), {
		_name: 'https://cdn.other.test/a.js',
		_serverTiming: [metric('site-metric', 12)],
	});
	assert.equal(restricted.workerStart, 0);
	assert.equal(restricted.transferSize, 0);
	assert.equal(restricted.encodedBodySize, 0);
	assert.equal(restricted.decodedBodySize, 0);
	assert.equal(restricted.responseStart, 0);
	assert.equal(restricted.nextHopProtocol, '');
	assert.equal(restricted.deliveryType, '');
	assert.equal(restricted.responseStatus, 0);
	assert.equal(restricted.contentType, '');
	assert.deepEqual(restricted.serverTiming, []);
	const restrictedJson = restricted.toJSON();
	assert.equal(restrictedJson.transferSize, 0);
	assert.equal(restrictedJson.responseStatus, 0);
	assert.deepEqual(restrictedJson.serverTiming, []);

	// 2. Cross-origin with TAO + CORS + XHR + ENCODING exposes values and hides proxy markers
	const allowed = Object.assign(new PerformanceResourceTiming(), {
		_name: 'https://api.other.test/data.json',
		_serverTiming: [
			metric(TAO_MARKER),
			metric(CORS_MARKER),
			metric(XHR_MARKER),
			metric(ENCODING_MARKER, 0, 'br'),
			metric('app', 5),
		],
	});
	assert.equal(hasProxyMetric(allowed, TAO_MARKER), true);
	assert.equal(hasProxyMetric(allowed, TIMING_DENIED_MARKER), false);
	assert.equal(allowed.workerStart, 0);
	assert.equal(allowed.transferSize, 1234 + 300);
	assert.equal(allowed.nextHopProtocol, 'h2');
	assert.equal(allowed.deliveryType, '');
	assert.equal(allowed.contentEncoding, 'br');
	assert.equal(allowed.initiatorType, 'xmlhttprequest');
	assert.equal(allowed.responseStatus, 200);
	assert.equal(allowed.contentType, 'application/json');
	assert.equal(allowed.firstInterimResponseStart, 0);
	assert.equal(allowed.finalResponseHeadersStart, 50);
	assert.deepEqual(
		allowed.serverTiming.map((m) => m.name),
		['app'],
	);
	const allowedJson = allowed.toJSON();
	assert.equal(allowedJson.initiatorType, 'xmlhttprequest');
	assert.equal(allowedJson.transferSize, 1534);
	assert.equal(allowedJson.serverTiming.length, 1);

	// 3. Same-origin with TIMING_DENIED_MARKER is restricted
	const denied = Object.assign(new PerformanceResourceTiming(), {
		_name: 'https://app.example.test/redir',
		_serverTiming: [metric(TIMING_DENIED_MARKER)],
	});
	assert.equal(denied.responseStart, 0);
	assert.equal(denied.transferSize, 0);

	// 4. Navigation redirectCount subtracts HOPS_MARKER duration
	const nav = Object.assign(new PerformanceNavigationTiming(), {
		_name: 'https://app.example.test/',
		_redirectCount: 3,
		_serverTiming: [metric(HOPS_MARKER, 2)],
	});
	assert.equal(nav.redirectCount, 1);
});
