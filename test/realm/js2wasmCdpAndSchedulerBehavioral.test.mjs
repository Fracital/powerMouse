import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					initJs2Wasm,
					resetJs2WasmInstance,
					liftScopesWithRust,
				} from './src/vdom/js2wasmLoader.ts';
				export {
					CDPBridge,
					CDP_ERROR_CODES,
				} from './src/devtools/CDPBridge.ts';
				export {
					installWorkerBrowserParityApis,
				} from './src/vdom/WorkerBrowserParityApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function leb128(n) {
	const out = [];
	let v = n >>> 0;
	do {
		let b = v & 0x7f;
		v >>>= 7;
		if (v !== 0) b |= 0x80;
		out.push(b);
	} while (v !== 0);
	return out;
}

function section(id, body) {
	return [id, ...leb128(body.length), ...body];
}

function encodeName(s) {
	const bytes = Array.from(new TextEncoder().encode(s));
	return [...leb128(bytes.length), ...bytes];
}

/**
 * Builds a minimal valid WebAssembly module exposing the js2wasm ABI:
 * memory, alloc, dealloc, lift_scopes, meta_ptr, meta_len, out_ptr, out_len.
 */
function buildLiftWasmBytes(metaStr, outStr = '', status = 0) {
	const enc = new TextEncoder();
	const meta = Array.from(enc.encode(metaStr));
	const out = Array.from(enc.encode(outStr));
	const META_PTR = 1024;
	const OUT_PTR = 2048;

	// Types:
	// 0: () -> i32
	// 1: (i32) -> i32
	// 2: (i32, i32) -> ()
	// 3: (i32, i32, i32, i32) -> i32
	const typeSec = section(
		1,
		[
			4, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0, 0x60,
			4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
		],
	);

	// Functions: alloc(1), dealloc(2), lift_scopes(3), meta_ptr(0), meta_len(0), out_ptr(0), out_len(0)
	const funcSec = section(3, [7, 1, 2, 3, 0, 0, 0, 0]);
	const memSec = section(5, [1, 0x00, 1]);

	const exportsList = [
		['memory', 0x02, 0],
		['alloc', 0x00, 0],
		['dealloc', 0x00, 1],
		['lift_scopes', 0x00, 2],
		['meta_ptr', 0x00, 3],
		['meta_len', 0x00, 4],
		['out_ptr', 0x00, 5],
		['out_len', 0x00, 6],
	];
	const exportBody = [exportsList.length];
	for (const [name, kind, idx] of exportsList) {
		exportBody.push(...encodeName(name), kind, idx);
	}
	const exportSec = section(7, exportBody);

	const constI32Body = (val) => {
		const b = [0, 0x41, ...leb128(val), 0x0b];
		return [...leb128(b.length), ...b];
	};
	const noopBody = [2, 0, 0x0b];
	const codeSec = section(10, [
		7,
		...constI32Body(16),
		...noopBody,
		...constI32Body(status),
		...constI32Body(META_PTR),
		...constI32Body(meta.length),
		...constI32Body(OUT_PTR),
		...constI32Body(out.length),
	]);

	const dataSeg = (offset, bytes) => [
		0,
		0x41,
		...leb128(offset),
		0x0b,
		...leb128(bytes.length),
		...bytes,
	];
	const dataSec = section(11, [
		2,
		...dataSeg(META_PTR, meta),
		...dataSeg(OUT_PTR, out),
	]);

	return new Uint8Array([
		0x00,
		0x61,
		0x73,
		0x6d,
		0x01,
		0x00,
		0x00,
		0x00,
		...typeSec,
		...funcSec,
		...memSec,
		...exportSec,
		...codeSec,
		...dataSec,
	]);
}

test('liftScopesWithRust validates empty input, malformed JSON, null meta, and non-zero status', async () => {
	const { initJs2Wasm, resetJs2WasmInstance, liftScopesWithRust } =
		await loadModules();

	assert.deepEqual(liftScopesWithRust('', 's0'), {
		code: '',
		lifted: false,
		fnIds: [],
	});
	assert.deepEqual(liftScopesWithRust('   ', 's0'), {
		code: '   ',
		lifted: false,
		fnIds: [],
	});

	try {
		initJs2Wasm(buildLiftWasmBytes('{not-json'));
		const badJson = liftScopesWithRust('const x = 1;', 's1');
		assert.equal(badJson.lifted, false);
		assert.equal(badJson.code, 'const x = 1;');
		assert.deepEqual(badJson.fnIds, []);
		assert.ok(typeof badJson.reason === 'string' && badJson.reason.length > 0);

		initJs2Wasm(buildLiftWasmBytes('null'));
		const nullMeta = liftScopesWithRust('const x = 2;', 's2');
		assert.equal(nullMeta.lifted, false);
		assert.equal(nullMeta.code, 'const x = 2;');
		assert.deepEqual(nullMeta.fnIds, []);

		initJs2Wasm(buildLiftWasmBytes('parse error', '', 1));
		const failed = liftScopesWithRust('const x = 3;', 's3');
		assert.equal(failed.lifted, false);
		assert.equal(failed.reason, 'parse error');

		initJs2Wasm(
			buildLiftWasmBytes(
				JSON.stringify({ lifted: true, fnIds: ['f1'] }),
				'/*lifted*/',
				0,
			),
		);
		const ok = liftScopesWithRust('function f(){}', 's4');
		assert.deepEqual(ok, { code: '/*lifted*/', lifted: true, fnIds: ['f1'] });
	} finally {
		resetJs2WasmInstance();
	}
});

test('CDPBridge returns structured errors for invalid requests, unknown methods, missing sessions, and disposed bridge', async () => {
	const { CDPBridge, CDP_ERROR_CODES } = await loadModules();
	const bridge = new CDPBridge({ discoverTargets: false });

	const invalidObj = await bridge.dispatch(null);
	assert.equal(invalidObj.error.code, CDP_ERROR_CODES.INVALID_REQUEST);

	const invalidShape = await bridge.dispatch({ id: 1, method: 123 });
	assert.equal(invalidShape.error.code, CDP_ERROR_CODES.INVALID_REQUEST);

	const noDot = await bridge.dispatch({ id: 2, method: 'NoDomain' });
	assert.equal(noDot.error.code, CDP_ERROR_CODES.METHOD_NOT_FOUND);

	const unknownMethod = await bridge.dispatch({
		id: 3,
		method: 'Fake.missing',
	});
	assert.equal(unknownMethod.error.code, CDP_ERROR_CODES.METHOD_NOT_FOUND);

	const missingSession = await bridge.dispatch({
		id: 4,
		method: 'Target.getTargets',
		sessionId: 'session-does-not-exist',
	});
	assert.equal(missingSession.error.code, CDP_ERROR_CODES.SESSION_NOT_FOUND);

	bridge.dispose();
	const disposed = await bridge.dispatch({ id: 5, method: 'Fake.missing' });
	assert.equal(disposed.error.code, CDP_ERROR_CODES.BRIDGE_DISPOSED);
});

test('Scheduler.postTask rejects negative delays, honors AbortSignal, and clamps huge delays', async () => {
	const { installWorkerBrowserParityApis } = await loadModules();
	const win = { DOMException, EventTarget };
	installWorkerBrowserParityApis({
		target: win,
		currentUrl: () => 'https://example.test/',
	});

	const { scheduler } = win;
	assert.equal(await scheduler.postTask(() => 42), 42);

	await assert.rejects(
		() => scheduler.postTask(() => 1, { delay: -1 }),
		TypeError,
	);

	const preAborted = new AbortController();
	preAborted.abort(new Error('already-aborted'));
	await assert.rejects(
		() => scheduler.postTask(() => 1, { signal: preAborted.signal }),
		/already-aborted/,
	);

	const live = new AbortController();
	const pending = scheduler.postTask(() => 'never', {
		delay: 1e12,
		signal: live.signal,
	});
	live.abort(new Error('cancelled'));
	await assert.rejects(() => pending, /cancelled/);
});
