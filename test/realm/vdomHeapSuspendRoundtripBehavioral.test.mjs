import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { suspendHeap, resumeHeap } from './src/vdom/HeapSuspend.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			loader: 'ts',
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('HeapSuspend roundtrips cyclic graphs and built-in value types through JSON', async () => {
	const { suspendHeap, resumeHeap, VirtualDocument } = await loadModules();

	const srcDoc = new VirtualDocument();
	const cyclic = { name: 'root' };
	cyclic.self = cyclic;

	const nullProto = Object.create(null);
	nullProto.alpha = 1;

	const srcGlobals = {
		cyclic,
		nullProto,
		map: new Map([
			['k', 42],
			[1, 'one'],
		]),
		set: new Set(['a', 2]),
		date: new Date('2027-01-01T00:00:00.000Z'),
		regex: /abc\d+/gi,
		url: new URL('https://example.com/path?x=1#h'),
		big: 123456789012345678901234567890n,
		nan: Number.NaN,
		negZero: -0,
		negInf: Number.NEGATIVE_INFINITY,
		bytes: new Uint8Array([0, 1, 127, 255]),
	};

	const snap = suspendHeap({
		globalObject: srcGlobals,
		document: srcDoc,
		baselineGlobalKeys: new Set(),
	});
	const parsed = JSON.parse(JSON.stringify(snap));

	const dstDoc = new VirtualDocument();
	const dstGlobals = {};
	resumeHeap({
		globalObject: dstGlobals,
		document: dstDoc,
		evalInRealm: () => undefined,
		heap: parsed,
	});

	assert.equal(dstGlobals.cyclic.name, 'root');
	assert.equal(dstGlobals.cyclic.self, dstGlobals.cyclic);

	assert.equal(Object.getPrototypeOf(dstGlobals.nullProto), null);
	assert.equal(dstGlobals.nullProto.alpha, 1);

	assert.ok(dstGlobals.map instanceof Map);
	assert.equal(dstGlobals.map.get('k'), 42);
	assert.equal(dstGlobals.map.get(1), 'one');

	assert.ok(dstGlobals.set instanceof Set);
	assert.equal(dstGlobals.set.has('a'), true);
	assert.equal(dstGlobals.set.has(2), true);

	assert.ok(dstGlobals.date instanceof Date);
	assert.equal(dstGlobals.date.toISOString(), '2027-01-01T00:00:00.000Z');

	assert.ok(dstGlobals.regex instanceof RegExp);
	assert.equal(dstGlobals.regex.source, 'abc\\d+');
	assert.equal(dstGlobals.regex.flags, 'gi');

	assert.ok(dstGlobals.url instanceof URL);
	assert.equal(dstGlobals.url.href, 'https://example.com/path?x=1#h');

	assert.equal(dstGlobals.big, 123456789012345678901234567890n);
	assert.equal(Number.isNaN(dstGlobals.nan), true);
	assert.equal(Object.is(dstGlobals.negZero, -0), true);
	assert.equal(dstGlobals.negInf, Number.NEGATIVE_INFINITY);

	assert.ok(dstGlobals.bytes instanceof Uint8Array);
	assert.deepEqual([...dstGlobals.bytes], [0, 1, 127, 255]);
});

test('HeapSuspend preserves own __proto__ data property without polluting Object.prototype', async () => {
	const { suspendHeap, resumeHeap, VirtualDocument } = await loadModules();

	const payload = {};
	Object.defineProperty(payload, '__proto__', {
		value: { polluted: 'yes' },
		enumerable: true,
		writable: true,
		configurable: true,
	});

	const snap = suspendHeap({
		globalObject: { payload },
		document: new VirtualDocument(),
		baselineGlobalKeys: new Set(),
	});
	const parsed = JSON.parse(JSON.stringify(snap));

	const dstGlobals = {};
	resumeHeap({
		globalObject: dstGlobals,
		document: new VirtualDocument(),
		evalInRealm: () => undefined,
		heap: parsed,
	});

	assert.equal(Object.prototype.polluted, undefined);
	assert.equal(Object.hasOwn(dstGlobals.payload, '__proto__'), true);
	assert.deepEqual(dstGlobals.payload['__proto__'], { polluted: 'yes' });
	assert.equal(Object.getPrototypeOf(dstGlobals.payload), Object.prototype);
});
