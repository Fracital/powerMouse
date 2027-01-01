import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('nativeSpoof formats native function strings, prototype tags, and length properties', async () => {
	const {
		markNative,
		markNativePrototype,
		markNativeObject,
		installNativeToString,
		nativeToStringFor,
	} = await loadModule('src/vdom/nativeSpoof.ts');

	class FakeElement {
		get id() {
			return 'x';
		}
		click(a, b) {
			return [a, b];
		}
	}
	markNativePrototype(FakeElement, 'Element');
	assert.equal(FakeElement.prototype[Symbol.toStringTag], 'Element');

	const fn = markNative(
		function custom(x, y) {
			return x + y;
		},
		'custom',
		2,
	);
	assert.equal(fn.length, 2);
	assert.equal(nativeToStringFor(fn), 'function custom() { [native code] }');
	assert.equal(
		nativeToStringFor(FakeElement.prototype.click),
		'function click() { [native code] }',
	);
	const idGetter = Object.getOwnPropertyDescriptor(
		FakeElement.prototype,
		'id',
	).get;
	assert.equal(
		nativeToStringFor(idGetter),
		'function get id() { [native code] }',
	);

	const obj = { ping() {} };
	markNativeObject(obj, 'FakeObj');
	assert.equal(obj[Symbol.toStringTag], 'FakeObj');
	assert.equal(
		nativeToStringFor(obj.ping),
		'function ping() { [native code] }',
	);

	const ctx = vm.createContext({});
	const ctxFn = vm.runInContext('Function', ctx);
	ctx.Function = ctxFn;
	installNativeToString(ctx);
	assert.equal(
		ctxFn.prototype.toString.call(fn),
		'function custom() { [native code] }',
	);
	assert.equal(
		ctxFn.prototype.toString.call(idGetter),
		'function get id() { [native code] }',
	);
});

test('wsHandoff encodes/decodes close payloads, reassembles byte-by-byte frames, and rejects oversized frames', async () => {
	const {
		WS_HANDOFF_OP_TEXT,
		WS_HANDOFF_OP_BINARY,
		encodeHandoffWireFrame,
		encodeClosePayload,
		decodeClosePayload,
		HandoffWireStreamDecoder,
	} = await loadModule('src/vdom/wsHandoff.ts');

	const closeBytes = encodeClosePayload(1000, 'bye');
	assert.deepEqual(decodeClosePayload(closeBytes), {
		code: 1000,
		reason: 'bye',
	});
	assert.deepEqual(decodeClosePayload(new Uint8Array(0)), {
		code: 1005,
		reason: '',
	});

	const f1 = new Uint8Array(
		encodeHandoffWireFrame(
			WS_HANDOFF_OP_TEXT,
			new TextEncoder().encode('hello'),
		),
	);
	const f2 = new Uint8Array(
		encodeHandoffWireFrame(WS_HANDOFF_OP_BINARY, Uint8Array.of(1, 2, 3, 4)),
	);
	const combined = new Uint8Array(f1.length + f2.length);
	combined.set(f1, 0);
	combined.set(f2, f1.length);

	const decoder = new HandoffWireStreamDecoder();
	const out = [];
	for (let i = 0; i < combined.length; i++) {
		out.push(...decoder.push(combined.subarray(i, i + 1)));
	}
	assert.equal(out.length, 2);
	assert.equal(out[0].opcode, WS_HANDOFF_OP_TEXT);
	assert.equal(new TextDecoder().decode(out[0].payload), 'hello');
	assert.equal(out[1].opcode, WS_HANDOFF_OP_BINARY);
	assert.deepEqual(Array.from(out[1].payload), [1, 2, 3, 4]);

	// Oversized length header throws RangeError.
	const bad = new Uint8Array(5);
	bad[0] = WS_HANDOFF_OP_BINARY;
	new DataView(bad.buffer).setUint32(1, 0x7fffffff, false);
	assert.throws(() => new HandoffWireStreamDecoder().push(bad), RangeError);
});
