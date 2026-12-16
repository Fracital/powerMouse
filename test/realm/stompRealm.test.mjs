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
