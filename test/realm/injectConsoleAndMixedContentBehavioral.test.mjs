import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadModule(rel) {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, rel)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

test('ConsoleModule turns console.clear into a no-op while leaving other methods untouched', () => {
	const { default: ConsoleModule } = loadModule(
		'src/inject/modules/Console.ts',
	);
	let cleared = 0;
	let logged = 0;
	const consoleObj = {
		clear: () => {
			cleared++;
		},
		log: () => {
			logged++;
		},
	};
	const client = {
		global: { console: consoleObj },
		getModule: () => ({
			wrapFunction: (_orig, handler) =>
				function (...args) {
					return handler(_orig, this, args);
				},
		}),
	};
	new ConsoleModule(client).apply();
	assert.equal(consoleObj.clear(), undefined);
	assert.equal(cleared, 0);
	consoleObj.log('ok');
	assert.equal(logged, 1);
});

test('MixedContentModule blocks active HTTP scripts and upgrades passive HTTP images on HTTPS context', () => {
	const { default: MixedContentModule } = loadModule(
		'src/inject/modules/MixedContent.ts',
	);
	const listeners = [];
	const client = {
		isDOM: false,
		upgradeInsecureRequests: false,
		names: { client: '__c' },
		url: {
			url: new URL('https://site.test/page'),
			toString: () => 'https://site.test/page',
		},
		global: {
			console: { error: () => {}, warn: () => {} },
		},
		onServiceWorkerMessage: (fn) => listeners.push(fn),
	};
	const mod = new MixedContentModule(client);
	mod.apply();
	assert.equal(listeners.length, 1);

	const active = mod.verdict(new URL('http://insecure.test/a.js'), 'script');
	assert.equal(active.action, 'block');

	const passive = mod.verdict(new URL('http://insecure.test/a.png'), 'image');
	assert.equal(passive.action, 'upgrade');
});
