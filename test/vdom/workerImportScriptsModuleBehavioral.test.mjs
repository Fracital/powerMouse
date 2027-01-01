import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadImportScriptsModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-import-scripts-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		const timingStub = join(dir, 'timing.mjs');
		const errorsStub = join(dir, 'errors.mjs');
		const routeStub = join(dir, 'routeURL.mjs');
		const scriptRouteStub = join(dir, 'scriptRoutes.mjs');
		const swTypesStub = join(dir, 'serviceWorkerTypes.mjs');

		writeFileSync(
			proxyStub,
			`
export default class ProxyModule {}
export function ownerOf(global, name) {
	return global;
}
`,
		);
		writeFileSync(
			timingStub,
			`
export function awayLoads(global) {
	return (routed) => !!global.__away?.has(routed);
}
`,
		);
		writeFileSync(
			errorsStub,
			`
export function failsToParse(client, input) {
	try {
		new URL(input, client.url.toString());
		return false;
	} catch {
		return true;
	}
}
export function withStack(err) {
	return err;
}
`,
		);
		writeFileSync(
			routeStub,
			`
export function routeRefused(resource) {
	return 'refused:' + resource.url.href;
}
export function routeURL(kind, resource) {
	return 'route:' + kind + ':' + resource.url.href;
}
`,
		);
		writeFileSync(
			scriptRouteStub,
			`
export function routeJS(resource, _base, _config, mode) {
	return 'js:' + mode + ':' + resource.url.href;
}
`,
		);
		writeFileSync(swTypesStub, `export const SW_IMPORT_ROUTE = 'sw-import';`);

		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export { default as ImportScriptsModule } from ${JSON.stringify(join(rootDir, 'src/inject/worker/modules/ImportScripts.ts'))};\nexport { default as StompURL } from ${JSON.stringify(join(rootDir, 'src/StompURL.ts'))};`,
		);

		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
						build.onResolve({ filter: /modules\/ResourceTiming$/ }, () => ({
							path: timingStub,
						}));
						build.onResolve({ filter: /nativeErrors$/ }, () => ({
							path: errorsStub,
						}));
						build.onResolve({ filter: /\.\.\/\.\.\/\.\.\/routeURL$/ }, () => ({
							path: routeStub,
						}));
						build.onResolve(
							{ filter: /\.\.\/\.\.\/\.\.\/scriptRoutes$/ },
							() => ({ path: scriptRouteStub }),
						);
						build.onResolve(
							{ filter: /\.\.\/\.\.\/\.\.\/serviceWorkerTypes$/ },
							() => ({ path: swTypesStub }),
						);
					},
				},
			],
		});
		const mod = await import(pathToFileURL(out).href);
		return {
			ImportScriptsModule: mod.ImportScriptsModule,
			StompURL: mod.StompURL,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeHarness(
	StompURL,
	{
		base = 'https://app.example/sw.js',
		serviceWorkerVersion = null,
		refusedUrls = new Set(),
		away = new Set(),
		onImport = () => {},
	} = {},
) {
	const calls = [];
	const verdicts = [];
	const proxyModule = {
		wrapFunction(target, wrapper) {
			return function (...args) {
				return wrapper(target, this, args);
			};
		},
	};
	const global = {
		DOMException,
		__away: away,
		importScripts(...args) {
			calls.push(args);
			return onImport(...args);
		},
	};
	const codec = {
		encode: (s) => s,
		decode: (s) => s,
		encodeStable: (s) => s,
	};
	const client = {
		global,
		url: new StompURL(base, codec, '/stomp/'),
		config: {},
		serviceWorkerVersion,
		getModule: () => proxyModule,
		requestVerdict(directive, url, flags) {
			verdicts.push({ directive, href: url.href, flags });
			return refusedUrls.has(url.href);
		},
	};
	return { client, global, calls, verdicts };
}

test('ImportScripts coerces once and delegates invalid URLs directly without verdict checks', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScriptsModule();
	const { client, global, calls, verdicts } = makeHarness(StompURL);
	new ImportScriptsModule(client).apply();

	let count = 0;
	const bad = {
		toString() {
			count++;
			return 'http://[::1';
		},
	};
	global.importScripts('/ok.js', bad);

	assert.equal(count, 1);
	assert.equal(verdicts.length, 0);
	assert.deepEqual(calls, [['/ok.js', 'http://[::1']]);
});

test('ImportScripts preflights empty call, routes SW vs generic vs refused scripts', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScriptsModule();
	const refused = new Set(['https://app.example/blocked.js']);
	const { client, global, calls, verdicts } = makeHarness(StompURL, {
		serviceWorkerVersion: 'v7',
		refusedUrls: refused,
	});
	new ImportScriptsModule(client).apply();

	global.importScripts('/a.js', '/blocked.js', 'data:text/javascript,void 0');

	assert.deepEqual(verdicts, [
		{
			directive: 'script-src-elem',
			href: 'https://app.example/a.js',
			flags: 2,
		},
		{
			directive: 'script-src-elem',
			href: 'https://app.example/blocked.js',
			flags: 2,
		},
		{
			directive: 'script-src-elem',
			href: 'data:text/javascript,void 0',
			flags: 2,
		},
	]);
	assert.deepEqual(calls, [
		[],
		['route:sw-import:v7:https://app.example/a.js'],
		['refused:https://app.example/blocked.js'],
		['js:generic:data:text/javascript,void 0'],
	]);
});

test('ImportScripts propagates module-worker preflight TypeError before judging URLs', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScriptsModule();
	const preflightError = new TypeError(
		'Module scripts do not support importScripts',
	);
	const { client, global, verdicts } = makeHarness(StompURL, {
		onImport(...args) {
			if (args.length === 0) throw preflightError;
		},
	});
	new ImportScriptsModule(client).apply();

	assert.throws(
		() => global.importScripts('/a.js'),
		(err) => err === preflightError,
	);
	assert.equal(verdicts.length, 0);
});

test('ImportScripts normalizes cross-origin and redirected-away errors to NetworkError', async () => {
	const { ImportScriptsModule, StompURL } = await loadImportScriptsModule();
	const nativeErr = new SyntaxError('unexpected token');

	// Cross-origin HTTP script failure becomes DOMException NetworkError
	{
		const { client, global } = makeHarness(StompURL, {
			onImport(...args) {
				if (args.length > 0) throw nativeErr;
			},
		});
		new ImportScriptsModule(client).apply();
		assert.throws(
			() => global.importScripts('https://cdn.other.example/lib.js'),
			(err) => {
				assert.equal(err.name, 'NetworkError');
				assert.match(
					err.message,
					/The script at 'https:\/\/cdn\.other\.example\/lib\.js' failed to load\./,
				);
				return true;
			},
		);
	}

	// Same-origin error passes through when not marked away
	{
		const { client, global } = makeHarness(StompURL, {
			onImport(...args) {
				if (args.length > 0) throw nativeErr;
			},
		});
		new ImportScriptsModule(client).apply();
		assert.throws(
			() => global.importScripts('/same.js'),
			(err) => err === nativeErr,
		);
	}

	// Same-origin route marked away by resource timing becomes NetworkError
	{
		const { client, global } = makeHarness(StompURL, {
			away: new Set(['js:generic:https://app.example/redir.js']),
			onImport(...args) {
				if (args.length > 0) throw nativeErr;
			},
		});
		new ImportScriptsModule(client).apply();
		assert.throws(
			() => global.importScripts('/redir.js'),
			(err) => {
				assert.equal(err.name, 'NetworkError');
				assert.match(
					err.message,
					/The script at 'https:\/\/app\.example\/redir\.js' failed to load\./,
				);
				return true;
			},
		);
	}
});
