import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as TimersModule } from './src/inject/modules/Timers.ts';
				export { default as MixedContentModule } from './src/inject/modules/MixedContent.ts';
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
				name: 'timers-mc-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/\.\/Proxy$/, 'Proxy'],
						[/mixedContentParts$/, 'mixedContentParts'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							rewriter: `export const modifyJS = (code) => 'rw:' + code;`,
							trusted: `export const trustedScript = (code) => 'ts:' + code;`,
							Proxy: `
								export default class ProxyModule {}
								export const ownerOf = (obj) => obj;
							`,
							mixedContentParts: `
								export const mixedContentParts = {
									noticeText: () => (notice, page) => ({
										level: notice.level ?? 'warn',
										text: notice.kind + '@' + page,
									}),
								};
							`,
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

test('TimersModule passes functions through, enforces Trusted Types and CSP, and rewrites string code', async () => {
	const { TimersModule } = await loadModules();
	const calls = [];
	const sinks = [];
	const proxyModule = {
		wrapFunction: (target, handler) =>
			function (...args) {
				return handler(target, this, args);
			},
	};
	const fakeGlobal = {
		setTimeout: (...args) => {
			calls.push({ name: 'setTimeout', args });
			return 11;
		},
		setInterval: (...args) => {
			calls.push({ name: 'setInterval', args });
			return 22;
		},
	};
	let trustedResult = 'ok';
	let cspBlocked = false;
	const client = {
		isWorker: true,
		baseURL: 'https://app.example/',
		config: {},
		global: fakeGlobal,
		getModule: () => proxyModule,
		trustedValue(val, _kind, sink) {
			sinks.push(sink);
			return trustedResult === null ? null : String(val);
		},
		codeEval: () => cspBlocked,
	};
	new TimersModule(client).apply();

	// Function callback passes straight through.
	const fn = () => {};
	assert.equal(fakeGlobal.setTimeout(fn, 10), 11);
	assert.equal(calls[0].args[0], fn);
	assert.equal(sinks.length, 0);

	// Trusted Types refusal returns 0 without calling native timer.
	trustedResult = null;
	assert.equal(fakeGlobal.setTimeout('alert(1)', 10), 0);
	assert.equal(sinks[0], 'WorkerGlobalScope setTimeout');
	assert.equal(calls.length, 1);

	// CSP codeEval refusal returns 0 without calling native timer.
	trustedResult = 'ok';
	cspBlocked = true;
	assert.equal(fakeGlobal.setInterval('alert(2)', 20), 0);
	assert.equal(sinks[1], 'WorkerGlobalScope setInterval');
	assert.equal(calls.length, 1);

	// Allowed string code is rewritten and wrapped via trustedScript.
	cspBlocked = false;
	assert.equal(fakeGlobal.setTimeout('1+1', 5), 11);
	assert.equal(calls[1].args[0], 'ts:rw:1+1');
});

test('MixedContentModule captures console methods early and routes SW notices with top/own URL', async () => {
	const { MixedContentModule } = await loadModules();
	const errors = [];
	const warns = [];
	let swListener = null;
	const topClient = { url: { toString: () => 'https://top.example/' } };
	const topWin = { $c: topClient };
	const fakeConsole = {
		error: (msg) => errors.push(msg),
		warn: (msg) => warns.push(msg),
	};
	const client = {
		isDOM: true,
		proxiedTop: topWin,
		names: { client: '$c' },
		upgradeInsecureRequests: false,
		url: {
			url: new URL('https://frame.example/p'),
			toString: () => 'https://frame.example/p',
		},
		global: {
			console: fakeConsole,
			document: { URL: 'https://frame.example/p' },
		},
		onServiceWorkerMessage: (fn) => {
			swListener = fn;
		},
	};
	const mod = new MixedContentModule(client);
	mod.apply();

	// Replace console.error after apply(): module must still invoke captured original.
	fakeConsole.error = () => {
		throw new Error('should not call replaced console.error');
	};

	swListener(null);
	swListener({ __stomp$mixedContent: 'not-array' });
	assert.equal(errors.length, 0);
	assert.equal(warns.length, 0);

	mod.report([
		{ kind: 'blocked', level: 'error' },
		{ kind: 'upgraded', level: 'warn' },
		null,
	]);
	assert.deepEqual(errors, ['blocked@https://top.example/']);
	assert.deepEqual(warns, ['upgraded@https://frame.example/p']);
});
