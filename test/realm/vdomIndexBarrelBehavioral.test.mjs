import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadVdomBarrel() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/index.ts')],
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

test('src/vdom/index.ts exports core symbols from every submodule cleanly', () => {
	const barrel = loadVdomBarrel();

	const expectedFunctionsAndClasses = [
		'EdgeBundleClient',
		'ClientCacheManifest',
		'encodePageBundleRequest',
		'decodePageBundleFrame',
		'adoptWsHandoff',
		'encodeHandoffWireFrame',
		'compileJsToWasm',
		'initJs2Wasm',
		'suspendHeap',
		'resumeHeap',
		'renderPageServerSide',
		'selectSrcsetCandidate',
		'matchesSelector',
		'parseSelectorList',
		'VirtualDocument',
		'VirtualElement',
		'parseHTMLDocument',
		'scopeCSS',
		'ScopedStyleEngine',
		'MutationRing',
		'LayoutGeometryCache',
		'ViewportHost',
		'WorkerPool',
		'tokenizeHtmlWasm',
		'decodeVdomHtmlTokens',
		'prewarmVdomWasmModules',
		'encodeWireFrame',
		'decodeWireFrame',
		'FrameMessageRouter',
		'VirtualFrameProxy',
		'VdomWorkerRuntime',
		'ShadowFrame',
		'createShadowFrame',
		'createRestrictedWindowProxy',
		'createRestrictedLocationProxy',
		'installWorkerDomGlobals',
		'installWorkerPlatformApis',
		'installWorkerGraphicsMediaApis',
		'installWorkerBrowserParityApis',
		'createVirtualPage',
		'installNativeToString',
		'markNative',
		'RemoteWorkerClient',
		'getRemoteSessionId',
	];

	for (const name of expectedFunctionsAndClasses) {
		assert.equal(
			typeof barrel[name],
			'function',
			`expected barrel.${name} to be a function/class`,
		);
	}

	assert.equal(typeof barrel.PB_WIRE_VERSION, 'number');
	assert.equal(typeof barrel.WS_HANDOFF_PORT, 'number');
	assert.equal(typeof barrel.WIRE_VERSION, 'number');
	assert.equal(typeof barrel.NODE_TYPE, 'object');
	assert.equal(typeof barrel.EVENT_PHASE, 'object');
	assert.equal(typeof barrel.MUTATION_OP, 'object');
	assert.equal(typeof barrel.WIRE_OP, 'object');
});
