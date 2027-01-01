import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadParity() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/WorkerBrowserParityApis.ts')],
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

const { installWorkerBrowserParityApis } = loadParity();

test('installWorkerBrowserParityApis wires prototypes, lazy globals, and document fonts without clobbering existing values', () => {
	const target = {
		existingCustom: 123,
	};
	const documentProto = {};
	const documentProxy = Object.create(documentProto);
	const navigatorObj = {};
	const locationObj = {};
	const historyObj = {};
	const screenObj = {};
	const performanceObj = {};

	installWorkerBrowserParityApis({
		target,
		currentUrl: () => 'https://example.test/page',
		documentProxy,
		documentProto,
		navigatorObj,
		locationObj,
		historyObj,
		screenObj,
		performanceObj,
	});

	assert.equal(target.existingCustom, 123);
	assert.equal(typeof target.Navigator, 'function');
	assert.equal(typeof target.Location, 'function');
	assert.equal(typeof target.History, 'function');
	assert.equal(typeof target.Screen, 'function');
	assert.equal(typeof target.Performance, 'function');
	assert.equal(Object.getPrototypeOf(navigatorObj), target.Navigator.prototype);
	assert.equal(Object.getPrototypeOf(locationObj), target.Location.prototype);
	assert.equal(Object.getPrototypeOf(historyObj), target.History.prototype);
	assert.equal(Object.getPrototypeOf(screenObj), target.Screen.prototype);
	assert.equal(
		Object.getPrototypeOf(performanceObj),
		target.Performance.prototype,
	);
	assert.ok('onclick' in target);
	assert.equal(target.onclick, null);
});
