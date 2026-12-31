import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

async function runCase({
	navType,
	throws,
	readyState = 'loading',
	probeType,
	probeEvent = 'load',
}) {
	const origDocument = globalThis.document;
	const origPerformance = globalThis.performance;
	let probeCreated = false;
	let probeRemoved = false;

	Reflect.defineProperty(globalThis, 'performance', {
		configurable: true,
		value: {
			getEntriesByType(kind) {
				if (throws) throw new Error('perf blocked');
				assert.equal(kind, 'navigation');
				return navType ? [{ type: navType }] : [];
			},
		},
	});

	Reflect.defineProperty(globalThis, 'document', {
		configurable: true,
		value: {
			readyState,
			createElement(tag) {
				assert.equal(tag, 'iframe');
				probeCreated = true;
				const listeners = new Map();
				return {
					style: {},
					srcdoc: undefined,
					setAttribute() {},
					addEventListener(type, cb) {
						listeners.set(type, cb);
					},
					removeEventListener(type) {
						listeners.delete(type);
					},
					remove() {
						probeRemoved = true;
					},
					contentWindow: {
						performance: {
							getEntriesByType: () => (probeType ? [{ type: probeType }] : []),
						},
					},
					_emit(type) {
						listeners.get(type)?.();
					},
				};
			},
			body: {
				append(probe) {
					queueMicrotask(() => probe._emit(probeEvent));
				},
			},
		},
	});

	try {
		const mod = await bundleAndImport('src/controller/hostReload.ts');
		const mode = await mod.hostReload();
		return { mode, probeCreated, probeRemoved };
	} finally {
		if (origDocument === undefined) delete globalThis.document;
		else
			Reflect.defineProperty(globalThis, 'document', {
				configurable: true,
				value: origDocument,
			});
		if (origPerformance === undefined) delete globalThis.performance;
		else
			Reflect.defineProperty(globalThis, 'performance', {
				configurable: true,
				value: origPerformance,
			});
	}
}

test('hostReload detects navigate, reload, hard reload, and error fallbacks', async () => {
	// Ordinary navigation resolves undefined with no probe iframe.
	assert.deepEqual(await runCase({ navType: 'navigate' }), {
		mode: undefined,
		probeCreated: false,
		probeRemoved: false,
	});

	// Throwing performance.getEntriesByType resolves undefined.
	assert.deepEqual(await runCase({ throws: true }), {
		mode: undefined,
		probeCreated: false,
		probeRemoved: false,
	});

	// Reload after load complete skips probe and resolves no-cache.
	assert.deepEqual(
		await runCase({ navType: 'reload', readyState: 'complete' }),
		{
			mode: 'no-cache',
			probeCreated: false,
			probeRemoved: false,
		},
	);

	// Hard reload: probe iframe reports navigation type 'reload'.
	assert.deepEqual(
		await runCase({
			navType: 'reload',
			readyState: 'loading',
			probeType: 'reload',
		}),
		{
			mode: 'reload',
			probeCreated: true,
			probeRemoved: true,
		},
	);

	// Soft reload: probe iframe reports navigation type 'navigate'.
	assert.deepEqual(
		await runCase({
			navType: 'reload',
			readyState: 'loading',
			probeType: 'navigate',
		}),
		{
			mode: 'no-cache',
			probeCreated: true,
			probeRemoved: true,
		},
	);

	// Probe error event falls back to no-cache and removes probe.
	assert.deepEqual(
		await runCase({
			navType: 'reload',
			readyState: 'loading',
			probeEvent: 'error',
		}),
		{
			mode: 'no-cache',
			probeCreated: true,
			probeRemoved: true,
		},
	);
});
