import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadPlatformApis() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/WorkerPlatformApis.ts')],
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

const api = loadPlatformApis();

test('VirtualMessageChannel delivers messages bidirectionally and stops after close', async () => {
	const ch = new api.VirtualMessageChannel();
	const received = [];
	ch.port2.onmessage = (ev) => received.push(ev.data);

	ch.port1.postMessage({ seq: 1 });
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(received, [{ seq: 1 }]);

	ch.port1.close();
	ch.port1.postMessage({ seq: 2 });
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(received, [{ seq: 1 }]);
});

test('WorkerPlatformApis discovers and rewrites module and classic worker dependencies', () => {
	const base = 'https://example.test/app/worker.js';
	const modSrc = `
		import foo from './foo.js';
		export { bar } from '../shared/bar.js';
		import 'https://cdn.test/lib.js';
	`;
	const deps = api.discoverModuleWorkerDependencies(modSrc, base);
	assert.ok(deps.includes('https://example.test/app/foo.js'));
	assert.ok(deps.includes('https://example.test/shared/bar.js'));
	assert.ok(deps.includes('https://cdn.test/lib.js'));

	const rewritten = api.rewriteModuleWorkerSpecifiers(
		modSrc,
		base,
		(u) => `proxied:${u}`,
	);
	assert.ok(rewritten.includes('proxied:./foo.js'));
	assert.ok(rewritten.includes('proxied:../shared/bar.js'));

	const classicSrc = `importScripts('./a.js', '/b.js');`;
	const scripts = api.discoverClassicWorkerImportScripts(classicSrc, base);
	assert.deepEqual(scripts, [
		'https://example.test/app/a.js',
		'https://example.test/b.js',
	]);
});
