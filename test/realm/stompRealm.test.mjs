import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let realmMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-realm-test-'));
	const outFile = join(tempDir, 'realm.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/index.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	realmMod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('StompRealm zero-overhead import and TC39 ShadowRealm boundary', () => {
	test('importing module does not mutate host globals or Object.prototype', () => {
		assert.equal(typeof realmMod.StompRealm, 'function');
		assert.equal(typeof realmMod.StompVM.createContext, 'function');
		assert.equal('__stomp_polluted__' in Object.prototype, false);
		assert.equal('__stomp_polluted__' in globalThis, false);
	});

	test('primitives cross the boundary in both directions', () => {
		const realm = new realmMod.StompRealm();
		try {
			assert.equal(realm.evaluate('40 + 2'), 42);
			assert.equal(realm.evaluate('"hello"'), 'hello');
			assert.equal(realm.evaluate('true'), true);
			assert.equal(realm.evaluate('null'), null);
			assert.equal(realm.evaluate('undefined'), undefined);
			assert.equal(realm.evaluate('123n'), 123n);
			assert.equal(typeof realm.evaluate('Symbol.for("stomp.sym")'), 'symbol');

			const echo = realm.evaluate('(x) => x');
			assert.equal(typeof echo, 'function');
			assert.equal(echo('abc'), 'abc');
			assert.equal(echo(99), 99);
			assert.equal(echo(null), null);
			assert.equal(echo(7n), 7n);
		} finally {
			realm.dispose();
		}
	});

	test('raw objects, arrays, Errors, Promises, and prototypes cannot cross the boundary', () => {
		const realm = new realmMod.StompRealm();
		try {
			assert.throws(() => realm.evaluate('({ a: 1 })'), TypeError);
			assert.throws(() => realm.evaluate('[1, 2, 3]'), TypeError);
			assert.throws(() => realm.evaluate('new Error("raw")'), TypeError);
			assert.throws(() => realm.evaluate('Promise.resolve(1)'), TypeError);
			assert.throws(() => realm.evaluate('Object.prototype'), TypeError);

			const accept = realm.evaluate('(x) => typeof x');
			assert.throws(() => accept({ bad: true }), TypeError);
			assert.throws(() => accept([1, 2]), TypeError);

			const returnObj = realm.evaluate('() => ({ leaked: true })');
			assert.throws(() => returnObj(), TypeError);
		} finally {
			realm.dispose();
		}
	});

	test('wrapped functions bind this=undefined, copy name/length, and are non-constructible', () => {
		const realm = new realmMod.StompRealm();
		try {
			const checkThis = realm.evaluate(`
				(function myFn(a, b) {
					'use strict';
					return this === undefined ? a + b : -1;
				})
			`);
			assert.equal(checkThis.name, 'wrapped myFn');
			assert.equal(checkThis.length, 2);
			assert.equal(checkThis.call({ evil: 1 }, 3, 4), 7);
			assert.throws(() => new checkThis(1, 2), TypeError);
		} finally {
			realm.dispose();
		}
	});

	test('cross-realm thrown errors become host TypeError and notify optional debugHook', () => {
		const debugEvents = [];
		const realm = new realmMod.StompRealm({
			id: 'err-realm',
			debugHook: (ev) => debugEvents.push(ev),
		});
		try {
			let caught;
			try {
				realm.evaluate('throw new RangeError("boom inside realm")');
			} catch (err) {
				caught = err;
			}
			assert.ok(caught instanceof TypeError);
			assert.match(caught.message, /boom inside realm/);
			assert.equal(debugEvents.length, 1);
			assert.equal(debugEvents[0].realmId, 'err-realm');
			assert.equal(debugEvents[0].direction, 'realm-to-host');
			assert.match(debugEvents[0].message, /boom inside realm/);

			// SyntaxError during evaluation remains a host SyntaxError per TC39 spec.
			assert.throws(() => realm.evaluate('function ('), SyntaxError);

			// Errors thrown from a wrapped function also convert to host TypeError.
			const thrower = realm.evaluate('() => { throw new Error("fn boom"); }');
			assert.throws(() => thrower(), TypeError);
			assert.equal(debugEvents.length, 2);
		} finally {
			realm.dispose();
		}
	});

	test('zero global prototype leakage between realm and host or sibling realms', () => {
		const realmA = new realmMod.StompRealm();
		const realmB = new realmMod.StompRealm();
		try {
			realmA.evaluate(`
				Object.prototype.__stomp_leak_test__ = 'fromA';
				Array.prototype.__stomp_array_leak__ = 123;
				globalThis.__stomp_global_leak__ = 'secretA';
			`);

			assert.equal('__stomp_leak_test__' in Object.prototype, false);
			assert.equal('__stomp_array_leak__' in Array.prototype, false);
			assert.equal('__stomp_global_leak__' in globalThis, false);

			assert.equal(
				realmB.evaluate('("__stomp_leak_test__" in Object.prototype)'),
				false,
			);
			assert.equal(
				realmB.evaluate('("__stomp_global_leak__" in globalThis)'),
				false,
			);

			// Wrapped host callbacks inside the realm must inherit the REALM's
			// Function.prototype, never the host's Function.prototype.
			const checkCallbackProto = realmA.evaluate(`
				(cb) => Object.getPrototypeOf(cb) === Function.prototype && cb(21) === 42
			`);
			const hostDouble = (n) => n * 2;
			assert.equal(checkCallbackProto(hostDouble), true);
		} finally {
			realmA.dispose();
			realmB.dispose();
		}
	});

	test('importValue loads modules via moduleLoader and enforces callable boundary', async () => {
		let loadCount = 0;
		const realm = new realmMod.StompRealm({
			moduleLoader: async (specifier) => {
				loadCount++;
				if (specifier === 'mod:math') {
					return `
						export const answer = 42;
						export function multiply(a, b) { return a * b; }
						export const rawObj = { forbidden: true };
					`;
				}
				throw new Error(`Unknown module: ${specifier}`);
			},
		});
		try {
			const answer = await realm.importValue('mod:math', 'answer');
			assert.equal(answer, 42);
			const multiply = await realm.importValue('mod:math', 'multiply');
			assert.equal(multiply(6, 7), 42);
			// Module is cached per specifier and not re-executed.
			assert.equal(loadCount, 1);

			await assert.rejects(
				() => realm.importValue('mod:math', 'rawObj'),
				TypeError,
			);
			await assert.rejects(
				() => realm.importValue('mod:math', 'missingExport'),
				TypeError,
			);
		} finally {
			realm.dispose();
		}
	});

	test('content-hash compilation cache records hits on repeated evaluation', () => {
		const realm = new realmMod.StompRealm({
			rewriter: (src) => src,
		});
		try {
			assert.equal(realm.evaluate('10 + 5'), 15);
			assert.equal(realm.evaluate('10 + 5'), 15);
			const stats = realm.stats();
			assert.equal(stats.evaluations, 2);
			assert.equal(stats.cacheMisses, 1);
			assert.equal(stats.cacheHits, 1);
		} finally {
			realm.dispose();
		}
	});
});

describe('Isolated network, storage, cookies, origin, and CSP across sibling realms', () => {
	test('two sibling realms have completely isolated storage, cookies, origin, and fetch', async () => {
		const requestsA = [];
		const requestsB = [];

		const realmA = new realmMod.StompRealm({
			origin: 'https://alpha.example',
			network: {
				fetch: async (url, init) => {
					const cookie = new Headers(init?.headers).get('cookie') ?? '';
					requestsA.push({ url: String(url), cookie });
					return new Response('from-alpha', {
						status: 200,
						headers: {
							'set-cookie': 'sid=alpha-secret; HttpOnly; Path=/',
						},
					});
				},
			},
		});

		const realmB = new realmMod.StompRealm({
			origin: 'https://beta.example',
			network: {
				holyWisp: {
					fetch: async (url, init) => {
						const cookie = new Headers(init?.headers).get('cookie') ?? '';
						requestsB.push({ url: String(url), cookie });
						return new Response('from-holywisp-beta', { status: 200 });
					},
				},
			},
		});

		try {
			assert.equal(realmA.evaluate('location.origin'), 'https://alpha.example');
			assert.equal(realmB.evaluate('location.origin'), 'https://beta.example');

			realmA.evaluate(`
				localStorage.setItem('token', 'A-local');
				sessionStorage.setItem('tab', 'A-session');
				document.cookie = 'theme=dark; Path=/';
			`);
			realmB.evaluate(`
				localStorage.setItem('token', 'B-local');
				sessionStorage.setItem('tab', 'B-session');
				document.cookie = 'theme=light; Path=/';
			`);

			assert.equal(realmA.evaluate('localStorage.getItem("token")'), 'A-local');
			assert.equal(realmB.evaluate('localStorage.getItem("token")'), 'B-local');
			assert.equal(
				realmA.evaluate('sessionStorage.getItem("tab")'),
				'A-session',
			);
			assert.equal(
				realmB.evaluate('sessionStorage.getItem("tab")'),
				'B-session',
			);
			assert.equal(realmA.evaluate('document.cookie'), 'theme=dark');
			assert.equal(realmB.evaluate('document.cookie'), 'theme=light');

			// First fetch on A receives HttpOnly Set-Cookie; second fetch sends it,
			// while document.cookie still hides HttpOnly.
			const resA1 = await realmA.environment.fetch('/api/login');
			assert.equal(await resA1.text(), 'from-alpha');
			assert.equal(realmA.evaluate('document.cookie'), 'theme=dark');

			await realmA.environment.fetch('/api/me');
			assert.equal(requestsA.length, 2);
			assert.match(requestsA[1].cookie, /sid=alpha-secret/);
			assert.match(requestsA[1].cookie, /theme=dark/);

			// Realm B uses holyWisp transport and never sees Realm A's cookies.
			const resB = await realmB.environment.fetch('/api/info');
			assert.equal(await resB.text(), 'from-holywisp-beta');
			assert.equal(requestsB.length, 1);
			assert.equal(requestsB[0].cookie, 'theme=light');
		} finally {
			realmA.dispose();
			realmB.dispose();
		}
	});

	test('virtual CSP enforces connect-src and script-src', async () => {
		const violations = [];
		const realm = new realmMod.StompRealm({
			origin: 'https://app.example',
			csp: "default-src 'self'; script-src 'unsafe-eval'; connect-src https://api.example",
			onCSPViolation: (ev) => violations.push(ev),
			network: {
				fetch: async () => new Response('ok'),
			},
		});
		try {
			assert.equal(realm.evaluate('1 + 1'), 2);
			const allowed = await realm.environment.fetch('https://api.example/data');
			assert.equal(await allowed.text(), 'ok');

			await assert.rejects(
				() => realm.environment.fetch('https://evil.example/steal'),
				TypeError,
			);
			assert.equal(violations.length, 1);
			assert.equal(violations[0].directive, 'connect-src');
		} finally {
			realm.dispose();
		}

		// Policy without 'unsafe-eval' blocks string evaluation.
		const strictRealm = new realmMod.StompRealm({
			origin: 'https://strict.example',
			csp: "default-src 'none'",
		});
		try {
			assert.throws(() => strictRealm.evaluate('1 + 1'), TypeError);
		} finally {
			strictRealm.dispose();
		}
	});
});

describe('StompVM node:vm-compatible API', () => {
	test('createContext, isContext, Script compile cache, runInContext, runInNewContext', () => {
		const sandbox = { count: 10 };
		assert.equal(realmMod.isContext(sandbox), false);
		const ctx = realmMod.createContext(sandbox);
		assert.equal(ctx, sandbox);
		assert.equal(realmMod.isContext(ctx), true);

		try {
			const script1 = new realmMod.Script('count += 5; Array.isArray([1, 2])');
			const script2 = new realmMod.Script('count += 5; Array.isArray([1, 2])');
			assert.equal(script1.contentHash, script2.contentHash);
			assert.equal(script2.cacheHit, true);

			assert.equal(script1.runInContext(ctx), true);
			assert.equal(ctx.count, 15);
			assert.equal(script2.runInContext(ctx), true);
			assert.equal(ctx.count, 20);

			// Isolated intrinsics: mutating Object.prototype in VM context does not
			// leak to host Object.prototype.
			realmMod.runInContext('Object.prototype.__vm_isolated__ = true;', ctx);
			assert.equal('__vm_isolated__' in Object.prototype, false);

			const freshResult = realmMod.runInNewContext('a * b', { a: 6, b: 7 });
			assert.equal(freshResult, 42);

			const hostResult = new realmMod.Script('2 + 3').runInThisContext();
			assert.equal(hostResult, 5);
		} finally {
			realmMod.disposeContext(ctx);
		}
	});
});

describe('Deterministic dispose() cancels timers, microtasks, rAF, fetches, and sockets', () => {
	test('dispose cancels all pending timers, rAF, microtasks, aborts in-flight fetch, and closes sockets', async () => {
		let timeoutFired = false;
		let intervalFired = false;
		let rafFired = false;
		let microtaskFired = false;
		let fetchAborted = false;
		let socketClosed = false;

		class MockWebSocket {
			close() {
				socketClosed = true;
			}
		}

		const realm = new realmMod.StompRealm({
			origin: 'https://dispose.example',
			network: {
				WebSocket: MockWebSocket,
				fetch: (_url, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => {
							fetchAborted = true;
							reject(new DOMException('Aborted', 'AbortError'));
						});
					}),
			},
		});

		realm.environment.setTimeout(() => {
			timeoutFired = true;
		}, 20);
		realm.environment.setInterval(() => {
			intervalFired = true;
		}, 15);
		realm.environment.requestAnimationFrame(() => {
			rafFired = true;
		});
		realm.environment.queueMicrotask(() => {
			microtaskFired = true;
		});
		realm.environment.createWebSocket('wss://dispose.example/ws');

		const pendingFetch = realm.environment
			.fetch('/slow-endpoint')
			.catch(() => 'aborted');

		assert.equal(realm.stats().environment.activeTimers, 2);
		assert.equal(realm.stats().environment.activeAnimationFrames, 1);
		assert.equal(realm.stats().environment.activeAborts, 1);
		assert.equal(realm.stats().environment.activeConnections, 1);

		// Dispose synchronously before microtasks/timers/fetch settle.
		realm.dispose();

		const fetchOutcome = await pendingFetch;
		assert.equal(fetchOutcome, 'aborted');
		assert.equal(fetchAborted, true);
		assert.equal(socketClosed, true);

		// Wait longer than the scheduled timer delays to verify none fired.
		await new Promise((r) => setTimeout(r, 60));

		assert.equal(timeoutFired, false);
		assert.equal(intervalFired, false);
		assert.equal(rafFired, false);
		assert.equal(microtaskFired, false);

		const finalStats = realm.stats();
		assert.equal(finalStats.disposed, true);
		assert.equal(finalStats.environment.activeTimers, 0);
		assert.equal(finalStats.environment.activeAnimationFrames, 0);
		assert.equal(finalStats.environment.activeAborts, 0);
		assert.equal(finalStats.environment.activeConnections, 0);

		assert.throws(() => realm.evaluate('1 + 1'), TypeError);
		await assert.rejects(() => realm.importValue('x', 'y'), TypeError);
	});

	test('compartment fallback mode isolates globalThis and enforces callable boundary', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			origin: 'https://worker.example',
		});
		try {
			assert.equal(realm.stats().isolationMode, 'compartment');
			realm.evaluate('globalThis.__compartment_only__ = 777');
			assert.equal(realm.evaluate('__compartment_only__'), 777);
			assert.equal('__compartment_only__' in globalThis, false);
			assert.throws(() => realm.evaluate('({ nope: 1 })'), TypeError);
		} finally {
			realm.dispose();
		}
	});
});

describe('Cross-realm StorageEvent synchronization', () => {
	test('localStorage mutations notify same-origin sibling realms (not writer, not other origins, not disposed)', () => {
		const realmA = new realmMod.StompRealm({
			url: 'https://sync.example/page-a',
		});
		const realmB = new realmMod.StompRealm({
			url: 'https://sync.example/page-b',
		});
		const realmC = new realmMod.StompRealm({
			url: 'https://sync.example/page-c',
		});
		const realmOther = new realmMod.StompRealm({
			url: 'https://other.example/page',
		});

		try {
			// Writer realm A listens: must NOT receive its own mutations per HTML spec.
			realmA.evaluate(`
				globalThis.__events = [];
				window.addEventListener('storage', (e) => {
					globalThis.__events.push({
						type: e.type,
						key: e.key,
						oldValue: e.oldValue,
						newValue: e.newValue,
						url: e.url,
						sameArea: e.storageArea === localStorage,
						ownProto: Object.getPrototypeOf(e) === Object.prototype,
					});
				});
			`);

			// Sibling realm B uses addEventListener.
			realmB.evaluate(`
				globalThis.__events = [];
				window.addEventListener('storage', (e) => {
					globalThis.__events.push({
						type: e.type,
						key: e.key,
						oldValue: e.oldValue,
						newValue: e.newValue,
						url: e.url,
						sameArea: e.storageArea === localStorage,
						ownProto: Object.getPrototypeOf(e) === Object.prototype,
					});
				});
			`);

			// Sibling realm C uses a custom window.dispatchEvent (like VDOM host).
			realmC.evaluate(`
				globalThis.__customEvents = [];
				window.dispatchEvent = (e) => {
					globalThis.__customEvents.push(e.type + ':' + e.key + ':' + e.oldValue + '->' + e.newValue);
					return true;
				};
			`);

			// Different-origin realm must never be notified.
			realmOther.evaluate(`
				globalThis.__events = [];
				window.addEventListener('storage', (e) => {
					globalThis.__events.push(e.key);
				});
			`);

			// 1. setItem (new key)
			realmA.evaluate(`localStorage.setItem('theme', 'dark')`);
			// 2. setItem (no-op same value: must not fire)
			realmA.evaluate(`localStorage.setItem('theme', 'dark')`);
			// 3. setItem (update value)
			realmA.evaluate(`localStorage.setItem('theme', 'light')`);
			// 4. sessionStorage (must not fire cross-realm storage event)
			realmA.evaluate(`sessionStorage.setItem('ephemeral', '1')`);
			// 5. removeItem (missing key: must not fire)
			realmA.evaluate(`localStorage.removeItem('missing')`);
			// 6. removeItem (existing key)
			realmA.evaluate(`localStorage.removeItem('theme')`);
			// 7. clear (empty: must not fire)
			realmA.evaluate(`localStorage.clear()`);
			// 8. setItem then clear (non-empty: must fire with null fields)
			realmA.evaluate(`localStorage.setItem('a', '1'); localStorage.clear();`);

			assert.equal(realmA.evaluate('globalThis.__events.length'), 0);
			assert.equal(realmOther.evaluate('globalThis.__events.length'), 0);

			const bEvents = JSON.parse(
				realmB.evaluate('JSON.stringify(globalThis.__events)'),
			);
			assert.deepEqual(bEvents, [
				{
					type: 'storage',
					key: 'theme',
					oldValue: null,
					newValue: 'dark',
					url: 'https://sync.example/page-a',
					sameArea: true,
					ownProto: true,
				},
				{
					type: 'storage',
					key: 'theme',
					oldValue: 'dark',
					newValue: 'light',
					url: 'https://sync.example/page-a',
					sameArea: true,
					ownProto: true,
				},
				{
					type: 'storage',
					key: 'theme',
					oldValue: 'light',
					newValue: null,
					url: 'https://sync.example/page-a',
					sameArea: true,
					ownProto: true,
				},
				{
					type: 'storage',
					key: 'a',
					oldValue: null,
					newValue: '1',
					url: 'https://sync.example/page-a',
					sameArea: true,
					ownProto: true,
				},
				{
					type: 'storage',
					key: null,
					oldValue: null,
					newValue: null,
					url: 'https://sync.example/page-a',
					sameArea: true,
					ownProto: true,
				},
			]);

			const cEvents = JSON.parse(
				realmC.evaluate('JSON.stringify(globalThis.__customEvents)'),
			);
			assert.deepEqual(cEvents, [
				'storage:theme:null->dark',
				'storage:theme:dark->light',
				'storage:theme:light->null',
				'storage:a:null->1',
				'storage:null:null->null',
			]);

			// Disposing realmC unregisters it cleanly so further writes do not reach it.
			realmC.dispose();
			realmA.evaluate(`localStorage.setItem('afterDispose', 'yes')`);
			assert.equal(realmB.evaluate('globalThis.__events.length'), 6);
		} finally {
			realmA.dispose();
			realmB.dispose();
			realmC.dispose();
			realmOther.dispose();
		}
	});
});

describe('Compartment classic-script global persistence and Function binding', () => {
	test('persists top-level var, function, class, const/let, binds top-level and Function this, while preserving CRIT-5 isolation', () => {
		const realm = new realmMod.StompRealm({ isolationMode: 'compartment' });
		try {
			// 1. Sequential classic script evaluations (`\n;undefined;` trailer):
			realm.evaluate(`
				var Roblox = Roblox || {};
				Roblox.EnvironmentUrls = { api: 'https://apis.roblox.com' };
				var uninitGlobal;
				function verifyBundles() { return Roblox.EnvironmentUrls.api; }
				class ScriptTracker { tag() { return 'ok'; } }
				const constSecret = 42;
				let mutableCounter = 10;
			\n;undefined;`);

			const merged = realm.evaluate(`
				var Roblox = Roblox || {};
				var uninitGlobal;
				mutableCounter += 5;
				JSON.stringify({
					api: Roblox.EnvironmentUrls && Roblox.EnvironmentUrls.api,
					hasUninit: 'uninitGlobal' in globalThis,
					uninitVal: typeof uninitGlobal,
					fnViaGlobal: typeof globalThis.verifyBundles === 'function' ? globalThis.verifyBundles() : null,
					clsOk: new ScriptTracker().tag(),
					clsNotEnumerable: Object.prototype.propertyIsEnumerable.call(globalThis, 'ScriptTracker'),
					constVal: constSecret,
					letVal: mutableCounter,
				});
			`);
			assert.deepEqual(JSON.parse(merged), {
				api: 'https://apis.roblox.com',
				hasUninit: true,
				uninitVal: 'undefined',
				fnViaGlobal: 'https://apis.roblox.com',
				clsOk: 'ok',
				clsNotEnumerable: false,
				constVal: 42,
				letVal: 15,
			});

			// 2. Top-level `this` and `(0, Function)(...)()` receive `globalThis`,
			// while inner strict functions and `Function('return typeof process')()` stay isolated.
			assert.equal(realm.evaluate('this === globalThis'), true);
			assert.equal(
				realm.evaluate('(0, Function)("return this === globalThis")()'),
				true,
			);
			assert.equal(
				realm.evaluate('Function("return typeof process")()'),
				'undefined',
			);
			assert.equal(
				realm.evaluate(
					'(function() { return typeof (this && this.process); })()',
				),
				'undefined',
			);
		} finally {
			realm.dispose();
		}
	});

	test('allowSloppyScripts: true supports sloppy with(...), Function binding, inner explicit strict, and globalThis binding', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			// Top-level `this === globalThis`, hoisted functions, and sloppy `with(...)` work.
			assert.equal(realm.evaluate('this === globalThis'), true);
			assert.equal(
				realm.evaluate('callBefore(); function callBefore() { return 42; }'),
				42,
			);
			assert.equal(realm.evaluate('globalThis.callBefore()'), 42);
			assert.equal(
				realm.evaluate(
					'var target = { a: 10, b: 32 }; with (target) { a + b; }',
				),
				42,
			);

			// `(0, Function)(...)()` and `Function(...)` run sloppy without forced `'use strict';`,
			// binding `this === globalThis` inside the Function body and honoring explicit receiver calls.
			assert.equal(
				realm.evaluate('(0, Function)("return this === globalThis")()'),
				true,
			);
			assert.equal(
				realm.evaluate(
					'Function("o", "with (o) { return x + 1; }")({ x: 41 })',
				),
				42,
			);
			assert.equal(
				realm.evaluate(
					'var ctx = { val: 77 }; Function("return this.val").call(ctx)',
				),
				77,
			);
			assert.equal(
				realm.evaluate(
					'(0, Function)("return (function() { return this; }).call(this) === globalThis")()',
				),
				true,
			);

			// Scripts or functions that explicitly declare `'use strict';` remain strict.
			assert.equal(
				realm.evaluate(
					'(function() { "use strict"; return this === undefined; })()',
				),
				true,
			);
			// Inner sloppy functions also bind `this` to `globalThis` (compartmentGlobal),
			// enabling Google Closure `(function(_){ var window = this; ... })(_)` patterns.
			assert.equal(
				realm.evaluate('(function() { return this === globalThis; })()'),
				true,
			);
			assert.equal(
				realm.evaluate(
					'function outerWithThis() { return (function() { return this === globalThis; })(); } outerWithThis();',
				),
				true,
			);
			realm.evaluate(`
				var _ = _ || {};
				(function(_) {
					var window = this;
					_._DumpException = function(e) { return window === globalThis ? 'dumped:' + e : 'bad'; };
				})(this._);
			`);
			assert.equal(
				realm.evaluate('var _ = _ || {}; _._DumpException("ok");'),
				'dumped:ok',
			);
			// Regexes inside `var` initializers and after `&&`/`||`/`===` do not drift depth
			// or block subsequent top-level function hoisting (e.g. krunk.io Emscripten ASM_CONSTS).
			assert.equal(
				realm.evaluate('var re = /[,;}"\']/, afterRe = 42; afterRe;'),
				42,
			);
			realm.evaluate(`
				var checkTarget = function(r) { return r && /[?&]target=/.test(r); };
				var eqCheck = function(s) { return s === /"/ && s !== /'/; };
				function kn_js_body() { return 'wasm-callable'; }
				var wasmImports = { F: kn_js_body };
			\n;undefined;`);
			assert.equal(
				realm.evaluate(
					'typeof wasmImports.F === "function" && wasmImports.F()',
				),
				'wasm-callable',
			);
			assert.equal(realm.evaluate('checkTarget("?target=1")'), true);
		} finally {
			realm.dispose();
		}
	});

	test('compartment mode environment bridge wires setTimeout, setInterval, rAF, localStorage, and console', async () => {
		const logged = [];
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
			origin: 'https://env-compartment.example',
			consoleHook: (level, args) => logged.push([level, ...args]),
		});
		try {
			const result = await new Promise((resolveDone, rejectDone) => {
				realm.installGlobals({
					__done: (v) => resolveDone(v),
					__fail: (e) => rejectDone(new Error(String(e))),
				});
				realm.evaluate(`
					try {
						localStorage.setItem('k', 'v');
						console.log('hi', 123);
						var count = 0;
						var iv = setInterval(function() {
							count++;
							if (count >= 2) {
								clearInterval(iv);
								requestAnimationFrame(function(ts) {
									setTimeout(function() {
										__done(localStorage.getItem('k') + ':' + count + ':' + (typeof ts === 'number'));
									}, 0);
								});
							}
						}, 1);
					} catch (e) {
						__fail(e && e.message ? e.message : e);
					}
				`);
			});
			assert.equal(result, 'v:2:true');
			assert.deepEqual(logged, [['log', 'hi', 123]]);
		} finally {
			realm.dispose();
		}
	});

	test('compartment mode handles adjacent class declarations, Function.prototype.call/apply/bind, and escape/unescape', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			// Adjacent minified class declarations without intervening semicolons
			realm.evaluate(
				'class EmscriptenEH{}class EmscriptenSjLj extends EmscriptenEH{tag(){return "eh";}}',
			);
			assert.equal(realm.evaluate('new EmscriptenSjLj().tag()'), 'eh');

			// Function.prototype.call / apply / bind and instanceof Function
			assert.equal(
				realm.evaluate(
					'var c = Function.prototype.call; var bound = c.bind(function(x) { return this.n + x; }, { n: 40 }); bound(2);',
				),
				42,
			);
			assert.equal(
				realm.evaluate('Function("return 1") instanceof Function'),
				true,
			);

			// Annex B escape / unescape and standard JS intrinsics
			assert.equal(
				realm.evaluate('unescape(escape("hello world!"))'),
				'hello world!',
			);
			assert.equal(
				realm.evaluate(
					'typeof Uint8ClampedArray === "function" && typeof BigInt64Array === "function" && typeof BigUint64Array === "function" && typeof AggregateError === "function" && typeof Intl === "object" && typeof WeakRef === "function" && typeof FinalizationRegistry === "function" && typeof atob === "function" && typeof btoa === "function" && typeof structuredClone === "function" && typeof queueMicrotask === "function"',
				),
				true,
			);
		} finally {
			realm.dispose();
		}
	});

	test('allowSloppyScripts: false retries strict-only SyntaxErrors without forced strict mode while preserving CRIT-5', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
		});
		try {
			// Strict-only SyntaxError fallback for classic scripts (and cached repeats).
			assert.equal(realm.evaluate('with ({ x: 41 }) { x + 1; }'), 42);
			assert.equal(realm.evaluate('with ({ x: 41 }) { x + 1; }'), 42);
			assert.equal(realm.evaluate('010'), 8);
			assert.equal(
				realm.evaluate(
					'(function() { var delVar = 1; return delete delVar; })()',
				),
				false,
			);
			assert.equal(
				realm.evaluate('function dupParam(a, a) { return a; } dupParam(1, 2);'),
				2,
			);
			assert.equal(
				realm.evaluate(
					'function evalAssign(arguments) { return arguments; } evalAssign(17);',
				),
				17,
			);

			// Strict-only SyntaxError fallback for compartment Function().
			assert.equal(
				realm.evaluate('Function("o", "with (o) { return v; }")({ v: 99 })'),
				99,
			);

			// Non-strict-only syntax errors still throw as expected.
			assert.throws(() => realm.evaluate('function ('), TypeError);

			// CRIT-5 isolation remains intact when allowSloppyScripts is false.
			assert.equal(
				realm.evaluate(
					'(function() { return typeof (this && this.process); })()',
				),
				'undefined',
			);
			assert.equal(realm.evaluate('(0, eval)("typeof process")'), 'undefined');
			assert.equal(
				realm.evaluate('Function("return typeof process")()'),
				'undefined',
			);
		} finally {
			realm.dispose();
		}
	});

	test('VirtualNamedNodeMap supports named attribute lookup like el.attributes["onsubmit"] and in-operator', async () => {
		const vdomOut = join(tempDir, 'vdom.mjs');
		await esbuild.build({
			entryPoints: [resolve('src/vdom/index.ts')],
			outfile: vdomOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			target: 'es2022',
		});
		const vdom = await import(pathToFileURL(vdomOut).href);
		const doc = new vdom.VirtualDocument({
			url: 'https://www.roblox.com/home',
		});
		const styleEngine = new vdom.ScopedStyleEngine('namednodemap-test');
		const target = {};
		const handle = vdom.installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.roblox.com/home',
			origin: 'https://www.roblox.com',
		});
		try {
			const div = handle.document.createElement('div');
			div.setAttribute('onsubmit', 't');
			assert.equal('onsubmit' in div.attributes, true);
			assert.equal('missing' in div.attributes, false);
			assert.equal(div.attributes.onsubmit?.value, 't');
			assert.equal(div.attributes.onsubmit?.expando === false, false);
			assert.equal(div.attributes[0]?.name, 'onsubmit');
			assert.equal(div.attributes.getNamedItem('onsubmit')?.value, 't');

			// Simulate ShadyDOM monkey-patching shared VDOM prototypes (Node.prototype.removeChild, etc.)
			// and verify dispose() restores the baseline so subsequent navigations are unpolluted.
			const origRemoveChild = target.Node.prototype.removeChild;
			target.Node.prototype.__shady_native_removeChild = origRemoveChild;
			target.Node.prototype.removeChild = function pollutedRemoveChild() {
				throw new Error('ShadyDOM stale closure');
			};
			handle.dispose();
			assert.equal(
				'__shady_native_removeChild' in vdom.VirtualNode.prototype,
				false,
			);
			assert.equal(vdom.VirtualNode.prototype.removeChild, origRemoveChild);

			const doc2 = new vdom.VirtualDocument({ url: 'https://duckduckgo.com/' });
			doc2.parseHTML('<!doctype html><html><body><div>ok</div></body></html>');
			assert.equal(doc2.body.firstChild?.textContent, 'ok');
			doc2.dispose();
		} finally {
			handle.dispose();
		}
	});

	test('compartment pre-lowering handles direct eval fallback, strict-only SyntaxError fallback, and CRIT-5 isolation', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
		});
		try {
			// Direct eval falls back to with(Proxy) and evaluates in compartment scope while remaining isolated.
			assert.equal(realm.evaluate('var evalX = 21; eval("evalX * 2")'), 42);
			assert.equal(realm.evaluate('eval("typeof process")'), 'undefined');

			// Top-level arguments and internal lowerer bindings cannot leak host/realm internals.
			assert.equal(realm.evaluate('typeof arguments'), 'undefined');
			assert.equal(realm.evaluate('typeof __vdom_env__'), 'undefined');
			assert.equal(realm.evaluate('typeof __vdom_lex__'), 'undefined');
			assert.equal(realm.evaluate('typeof __vdom_this__'), 'undefined');

			// Indirect eval and Function remain isolated.
			assert.equal(realm.evaluate('(0, eval)("typeof process")'), 'undefined');
			assert.equal(
				realm.evaluate('Function("return typeof process")()'),
				'undefined',
			);
			assert.equal(
				realm.evaluate(
					'(function() { return typeof (this && this.process); })()',
				),
				'undefined',
			);
		} finally {
			realm.dispose();
		}
	});

	test('compartment pre-lowering micro-benchmark vs with(Proxy) fallback', () => {
		const realmFast = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: true,
		});
		const realmProxy = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: false,
		});
		try {
			const workload = `
				(function(iters) {
					var acc = 0;
					for (var i = 0; i < iters; i++) {
						acc = (acc + Math.imul(i, 3) + (i & 7)) | 0;
					}
					return acc;
				})(4000);
			`;

			// Verify identical result and warm V8 ICs/caches.
			const expected = realmProxy.evaluate(workload);
			assert.equal(realmFast.evaluate(workload), expected);
			for (let w = 0; w < 25; w++) {
				realmFast.evaluate(workload);
				realmProxy.evaluate(workload);
			}

			const measureOps = (realm) => {
				let ops = 0;
				const t0 = performance.now();
				while (performance.now() - t0 < 150) {
					realm.evaluate(workload);
					ops++;
				}
				const dtSec = (performance.now() - t0) / 1000;
				return ops / dtSec;
			};

			const fastOps = measureOps(realmFast);
			const proxyOps = measureOps(realmProxy);
			const speedup = fastOps / proxyOps;
			console.log(
				`[bench] compartment prelowered=${Math.round(fastOps)} ops/s vs with(Proxy)=${Math.round(proxyOps)} ops/s (${speedup.toFixed(2)}x)`,
			);
			assert.ok(
				speedup > 1.5,
				`Expected prelowered compartment to be significantly faster than with(Proxy), got ${speedup.toFixed(2)}x`,
			);
		} finally {
			realmFast.dispose();
			realmProxy.dispose();
		}
	});

	test('pre-lowered compartment Function() handles default/destructured params, fallbacks, CRIT-5, and dispose cleanup', () => {
		const realmStrict = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: true,
			allowSloppyScripts: false,
		});
		const realmSloppy = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: true,
			allowSloppyScripts: true,
		});
		try {
			// Distinct function instances per call
			assert.equal(
				realmStrict.evaluate('Function("return 1") !== Function("return 1")'),
				true,
			);
			// Non-simple parameter lists (default + destructuring) work in strict mode
			assert.equal(
				realmStrict.evaluate(
					'Function("a = 10", "{ b }", "return a + b")(undefined, { b: 32 })',
				),
				42,
			);
			// Fallback to with(Proxy) on `with` statement and direct `eval`
			assert.equal(
				realmStrict.evaluate(
					'Function("o", "with (o) { return x * 2; }")({ x: 21 })',
				),
				42,
			);
			assert.equal(
				realmStrict.evaluate('Function("return eval(\'20 + 22\');")()'),
				42,
			);
			assert.equal(
				realmStrict.evaluate('Function("return eval(\'typeof process\');")()'),
				'undefined',
			);
			// Duplicate params / sloppy syntax retry while preserving CRIT-5
			assert.equal(
				realmStrict.evaluate(
					'Function("a, a", "return a + (typeof process)")(7, 9)',
				),
				'9undefined',
			);
			// SyntaxError still throws
			assert.throws(
				() => realmStrict.evaluate('Function("a", "return (")'),
				TypeError,
			);

			// CRIT-5 isolation in both strict and sloppy pre-lowered Function()
			for (const realm of [realmStrict, realmSloppy]) {
				assert.equal(
					realm.evaluate('Function("return typeof process")()'),
					'undefined',
				);
				assert.equal(
					realm.evaluate(
						'Function("return (function() { return typeof (this && this.process); })()")()',
					),
					'undefined',
				);
				assert.equal(
					realm.evaluate('(0, Function)("return this === globalThis")()'),
					true,
				);
			}

			// Verify dispose() clears backing (including non-enumerable & symbol keys) and caches
			realmStrict.evaluate(`
				Object.defineProperty(globalThis, '__nonEnumSecret', { value: 123, configurable: true, enumerable: false });
				globalThis[Symbol.for('stomp.dispose.sym')] = 'leak';
				Function('x', 'return x + 1')(1);
			`);
			realmStrict.dispose();
			const disposedStats = realmStrict.stats();
			assert.equal(disposedStats.disposed, true);
			assert.equal(disposedStats.cacheSize, 0);
			assert.equal(disposedStats.l1CacheSize, 0);
		} finally {
			realmStrict.dispose();
			realmSloppy.dispose();
		}
	});

	test('pre-lowered compartment Function() throughput micro-benchmark vs with(Proxy)', () => {
		const realmFast = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: true,
		});
		const realmProxy = new realmMod.StompRealm({
			isolationMode: 'compartment',
			prelowerCompartment: false,
		});
		try {
			// Workload 1: Dynamic Function() VM execution loop (like obfuscated Cloudflare challenge VMs)
			const vmExecWorkload = `
				(function() {
					var vm = new Function('iters', 'var acc = 0; for (var i = 0; i < iters; i++) { acc = (acc + Math.imul(i, 7) + (i & 15)) | 0; } return acc;');
					return vm(4000);
				})();
			`;
			const expectedExec = realmProxy.evaluate(vmExecWorkload);
			assert.equal(realmFast.evaluate(vmExecWorkload), expectedExec);

			for (let w = 0; w < 20; w++) {
				realmFast.evaluate(vmExecWorkload);
				realmProxy.evaluate(vmExecWorkload);
			}

			const measure = (realm, code) => {
				let ops = 0;
				const t0 = performance.now();
				while (performance.now() - t0 < 150) {
					realm.evaluate(code);
					ops++;
				}
				return ops / ((performance.now() - t0) / 1000);
			};

			const fastExecOps = measure(realmFast, vmExecWorkload);
			const proxyExecOps = measure(realmProxy, vmExecWorkload);
			const execSpeedup = fastExecOps / proxyExecOps;
			console.log(
				`[bench] compartment Function() VM exec: prelowered=${Math.round(fastExecOps)} ops/s vs with(Proxy)=${Math.round(proxyExecOps)} ops/s (${execSpeedup.toFixed(2)}x)`,
			);
			assert.ok(
				execSpeedup > 2,
				`Expected prelowered Function() to be >2x faster than with(Proxy), got ${execSpeedup.toFixed(2)}x`,
			);
		} finally {
			realmFast.dispose();
			realmProxy.dispose();
		}
	});

	test('strict new Function preserves undefined/null this and compartmentGlobal invariants hold', () => {
		const realm = new realmMod.StompRealm({ isolationMode: 'compartment' });
		try {
			assert.equal(
				realm.evaluate(
					'new Function("\'use strict\'; return this")() === undefined',
				),
				true,
			);
			assert.equal(
				realm.evaluate(
					'new Function("\'use strict\'; return this").call(null) === null',
				),
				true,
			);
			assert.equal(
				realm.evaluate(
					'new Function(\'"use strict"; return this\')() === undefined',
				),
				true,
			);
			assert.equal(
				realm.evaluate('new Function("return this")() === globalThis'),
				true,
			);

			for (const name of ['NaN', 'Infinity', 'undefined']) {
				const ok = realm.evaluate(
					`const d = Object.getOwnPropertyDescriptor(globalThis, ${JSON.stringify(name)}); d && d.writable === false && d.configurable === false;`,
				);
				assert.equal(ok, true, `${name} must be non-writable/non-configurable`);
			}

			assert.equal(
				realm.evaluate(
					'const o = Object.create(globalThis); o.window === globalThis && o.self === globalThis && o.globalThis === globalThis;',
				),
				true,
			);

			assert.equal(
				realm.evaluate(
					'delete window.Array && !("Array" in window) && window.Array === undefined && !Object.keys(window).includes("Array");',
				),
				true,
			);
		} finally {
			realm.dispose();
		}
	});

	test('importValue deduplicates in-flight loads and supports re-exports and destructured export const', async () => {
		let loadCount = 0;
		const modules = {
			'./base.js': 'export const a = 1, b = 2; export default 99;',
			'./reexport.js':
				"export { a, b as beta } from './base.js'; export * as baseNs from './base.js'; export const { x, y: z } = { x: 10, y: 20 }; export const [p, , q] = [3, 4, 5];",
			'./star.js': "export * from './base.js';",
			'./once.js': () => {
				loadCount++;
				return new Promise((res) =>
					setTimeout(() => res('export const val = 42;'), 15),
				);
			},
		};
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			moduleLoader: async (spec) => {
				const entry = modules[spec];
				if (typeof entry === 'function') return await entry();
				if (typeof entry === 'string') return entry;
				throw new Error(`missing module: ${spec}`);
			},
		});
		try {
			const [v1, v2] = await Promise.all([
				realm.importValue('./once.js', 'val'),
				realm.importValue('./once.js', 'val'),
			]);
			assert.equal(v1, 42);
			assert.equal(v2, 42);
			assert.equal(loadCount, 1);

			assert.equal(await realm.importValue('./reexport.js', 'a'), 1);
			assert.equal(await realm.importValue('./reexport.js', 'beta'), 2);
			assert.equal(await realm.importValue('./reexport.js', 'x'), 10);
			assert.equal(await realm.importValue('./reexport.js', 'z'), 20);
			assert.equal(await realm.importValue('./reexport.js', 'p'), 3);
			assert.equal(await realm.importValue('./reexport.js', 'q'), 5);

			assert.equal(await realm.importValue('./star.js', 'a'), 1);
			assert.equal(await realm.importValue('./star.js', 'b'), 2);
			await assert.rejects(() => realm.importValue('./star.js', 'default'));
		} finally {
			realm.dispose();
		}
	});

	test('withScopeProxy refuses to delete top-level lexical bindings in sloppy fallback mode', () => {
		const realm = new realmMod.StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
			prelowerCompartment: false,
		});
		try {
			realm.evaluate('let keepLex = 42;\n;undefined;');
			assert.equal(realm.evaluate('delete keepLex'), false);
			assert.equal(realm.evaluate('keepLex'), 42);
		} finally {
			realm.dispose();
		}
	});

	test('compartmentGlobal and withScopeProxy respect overwritten globalThis/self/window own properties', () => {
		const orig = process.getBuiltinModule;
		process.getBuiltinModule = undefined;
		let ctx;
		try {
			ctx = realmMod.createContext(
				{ customSeed: 1 },
				{ executionMode: 'native' },
			);
		} finally {
			process.getBuiltinModule = orig;
		}
		try {
			assert.equal(
				new realmMod.Script('globalThis === self && self === window', {
					executionMode: 'native',
				}).runInContext(ctx),
				true,
			);
			assert.equal(
				new realmMod.Script(
					`
					var g = globalThis;
					g.globalThis = 123;
					g.self = 456;
					g.window = 789;
					[
						Object.getOwnPropertyDescriptor(g, 'globalThis').value,
						g.globalThis,
						g.self,
						g.window,
					].join(',');
					`,
					{ executionMode: 'native' },
				).runInContext(ctx),
				'123,123,456,789',
			);
		} finally {
			realmMod.disposeContext(ctx);
		}
	});

	test('StompRealm and RealmEnvironment accept null options', () => {
		const env = new realmMod.RealmEnvironment(null);
		assert.equal(env.origin, 'https://stomp.invalid');
		const realm = new realmMod.StompRealm(null);
		try {
			assert.equal(realm.environment.origin, 'https://stomp.invalid');
		} finally {
			realm.dispose();
		}
		const vmCtx = realmMod.createContext({}, null);
		try {
			const script = new realmMod.Script('2 + 3', null);
			assert.equal(script.runInContext(vmCtx), 5);
		} finally {
			realmMod.disposeContext(vmCtx);
		}
	});
});
