import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let realmMod;
let workerMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-roblox-scripts-test-'));
	const realmOut = join(tempDir, 'realm.mjs');
	const workerOut = join(tempDir, 'vdomWorker.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/realm/index.ts')],
			outfile: realmOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/vdomWorker.ts')],
			outfile: workerOut,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
		}),
	]);
	realmMod = await import(pathToFileURL(realmOut).href);
	workerMod = await import(pathToFileURL(workerOut).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

describe('Roblox login script execution & compartmentLowerer ASI preservation', () => {
	test('preserves ASI before parenthesized free-global lookups (Roblox GoogleListener pattern)', () => {
		const { lowerCompartmentScript, StompRealm } = realmMod;
		const src = `
			function RBXBaseEventListener() {
				this.events = [];
			}
			GoogleListener = new RBXBaseEventListener()
			GoogleListener.handleEvent = function(event) { return !!event; }
			GoogleListener.fireEvent = function(processedEvent) {
				if (typeof _gaq !== 'undefined') {
					_gaq.push(processedEvent);
				}
			}
			GoogleListener.events = ['rbx_evt_initial_install_begin', 'rbx_evt_fmp'];
			if (typeof Roblox === 'undefined') { Roblox = {}; }
			Roblox.DeveloperConsoleWarning = {
				showWarning: function() { return 'STOP!'; }
			};
		`;
		const lowered = lowerCompartmentScript(src, { allowSloppy: true });
		assert.equal(lowered.prelowered, true);
		assert.match(
			lowered.code,
			/;(\('GoogleListener' in __stomp_lex__\?__stomp_lex__:__stomp_env__\))\.GoogleListener\.events/,
		);

		const realm = new StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			realm.evaluate(`${src}\n;undefined;`);
			assert.equal(
				realm.evaluate('GoogleListener.events.length'),
				2,
				'GoogleListener.events should be populated without calling fireEvent()',
			);
			assert.equal(
				realm.evaluate('Roblox.DeveloperConsoleWarning.showWarning()'),
				'STOP!',
			);
		} finally {
			realm.dispose();
		}
	});

	test('preserves ASI after literals, identifiers, ], ), ++, and object literals, and keeps non-ASI positions valid', () => {
		const { StompRealm } = realmMod;
		const realm = new StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			realm.evaluate(`
				var n = 0
				GlobalA = 1
				var s = "ok"
				GlobalB = 2
				var arr = [10]
				GlobalC = arr[0]
				var obj = { x: 3 }
				GlobalD = obj.x
				n++
				GlobalE = n
				if (true)
					GlobalF = 6
				var condVal = true ?
					GlobalA : GlobalB
				function retTest() {
					return
					GlobalA
				}
				GlobalRet = retTest()
				GlobalCond = condVal
				;undefined;
			`);
			assert.equal(realm.evaluate('GlobalA'), 1);
			assert.equal(realm.evaluate('GlobalB'), 2);
			assert.equal(realm.evaluate('GlobalC'), 10);
			assert.equal(realm.evaluate('GlobalD'), 3);
			assert.equal(realm.evaluate('GlobalE'), 1);
			assert.equal(realm.evaluate('GlobalF'), 6);
			assert.equal(realm.evaluate('GlobalRet'), undefined);
			assert.equal(realm.evaluate('GlobalCond'), 1);
		} finally {
			realm.dispose();
		}
	});

	test('preserves ASI when stripping top-level var/let/const before array destructuring', () => {
		const { StompRealm } = realmMod;
		const realm = new StompRealm({
			isolationMode: 'compartment',
			allowSloppyScripts: true,
		});
		try {
			realm.evaluate(`
				var obj = { a: 99 }
				const [first, second] = [41, 42]
				var next = obj
				let [third] = [43]
				;undefined;
			`);
			assert.equal(realm.evaluate('first'), 41);
			assert.equal(realm.evaluate('second'), 42);
			assert.equal(realm.evaluate('third'), 43);
		} finally {
			realm.dispose();
		}
	});

	test('VdomWorkerRuntime runs Roblox leanbase + inline ready + ReactLogin mount in compartment mode with zero errors', async () => {
		const { VdomWorkerRuntime } = workerMod;
		const origGetBuiltin = process.getBuiltinModule;
		const origWorkerGlobalScope = globalThis.WorkerGlobalScope;
		const origSelf = globalThis.self;
		const origConsoleError = console.error;
		const errors = [];

		globalThis.WorkerGlobalScope = function WorkerGlobalScope() {};
		globalThis.self = Object.create(globalThis.WorkerGlobalScope.prototype);
		process.getBuiltinModule = (id) =>
			id === 'node:vm' ? undefined : origGetBuiltin.call(process, id);
		console.error = (...args) => {
			errors.push(args.map(String).join(' '));
		};

		let runtime;
		try {
			const scriptsByUrl = new Map([
				[
					'https://js.rbxcdn.com/leanbase.js',
					`
						function RBXBaseEventListener() { this.events = []; }
						GoogleListener = new RBXBaseEventListener()
						GoogleListener.fireEvent = function(e) { window.__fired = e; }
						GoogleListener.events = ['rbx_evt_fmp']
						if (typeof Roblox === 'undefined') { Roblox = {}; }
						Roblox.DeveloperConsoleWarning = {
							showWarning: function() { window.__warningShown = true; }
						};
						window.__leanbaseCurrentScript = document.currentScript && document.currentScript.getAttribute('src');
					`,
				],
				[
					'https://js.rbxcdn.com/react-login.js',
					`
						document.addEventListener('DOMContentLoaded', function() {
							var base = document.getElementById('login-base');
							if (!base) return;
							base.innerHTML =
								'<form><input id="login-username" type="text">' +
								'<input id="login-password" type="password">' +
								'<button id="login-button" type="button">Log In</button></form>';
						});
					`,
				],
			]);

			let loadFinished = false;
			runtime = new VdomWorkerRuntime(
				(msg) => {
					if (
						msg &&
						typeof msg === 'object' &&
						msg.kind === 'LOAD_STATE' &&
						msg.loading === false
					) {
						loadFinished = true;
					}
				},
				{
					useWireProtocol: false,
					fetchResource: async (url) => {
						const code = scriptsByUrl.get(url);
						if (!code) throw new Error(`Unexpected URL: ${url}`);
						return code;
					},
				},
			);

			runtime.handleMessage({
				type: 'INIT',
				tabId: 'roblox-test',
				url: 'https://www.roblox.com/login',
				origin: 'https://www.roblox.com',
				html: `<!DOCTYPE html>
					<html>
						<head>
							<script src="https://js.rbxcdn.com/leanbase.js"></script>
							<script>
								document.addEventListener('DOMContentLoaded', function() {
									Roblox.DeveloperConsoleWarning.showWarning();
								});
							</script>
							<script src="https://js.rbxcdn.com/react-login.js"></script>
						</head>
						<body><div id="login-base"></div></body>
					</html>`,
			});

			// Restore node:vm lookup right after realm creation
			process.getBuiltinModule = origGetBuiltin;

			for (let i = 0; i < 40 && !loadFinished; i++) {
				await new Promise((r) => setTimeout(r, 25));
			}

			assert.equal(loadFinished, true);
			assert.deepEqual(errors, []);
			assert.equal(runtime.realm.evaluate('window.__warningShown'), true);
			assert.equal(
				runtime.realm.evaluate('window.__leanbaseCurrentScript'),
				'https://js.rbxcdn.com/leanbase.js',
			);
			assert.equal(runtime.realm.evaluate('document.currentScript'), null);
			assert.ok(runtime.doc.querySelector('#login-username'));
			assert.ok(runtime.doc.querySelector('#login-password'));
			assert.ok(runtime.doc.querySelector('#login-button'));
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			globalThis.WorkerGlobalScope = origWorkerGlobalScope;
			globalThis.self = origSelf;
			console.error = origConsoleError;
			runtime?.dispose();
		}
	});
});
