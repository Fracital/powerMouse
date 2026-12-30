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

test('HeapSuspend round-trips primitives, collections, typed arrays, Date, RegExp, and circular refs', async () => {
	const { suspendHeap, resumeHeap, VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const baseline = new Set(['document', 'window']);

	const cyclic = { name: 'root' };
	cyclic.self = cyclic;
	const arr = [1, 2];
	arr.push(arr);

	const sourceGlobal = {
		document: doc,
		window: null,
		nNull: null,
		nUndef: undefined,
		nNaN: Number.NaN,
		nInf: Number.POSITIVE_INFINITY,
		nNegInf: Number.NEGATIVE_INFINITY,
		nNegZero: -0,
		big: 98765432101234567890n,
		sym: Symbol.for('stomp.test.sym'),
		date: new Date('2026-01-02T03:04:05.000Z'),
		regex: /abc\d+/gi,
		url: new URL('https://example.test/a?b=1#c'),
		err: new TypeError('bad arg'),
		u8: new Uint8Array([10, 20, 30]),
		map: new Map([['k', 'v']]),
		set: new Set([1, 'two']),
		cyclic,
		arr,
		nullProto: Object.assign(Object.create(null), { x: 7 }),
	};
	sourceGlobal.window = sourceGlobal;

	const heap = suspendHeap({
		globalObject: sourceGlobal,
		document: doc,
		baselineGlobalKeys: baseline,
	});

	const destGlobal = { TypeError };
	const res = resumeHeap({
		globalObject: destGlobal,
		document: doc,
		heap,
		evalInRealm: (code) => {
			new Function(code)();
		},
	});
	assert.ok(!res.truncated);
	assert.equal(destGlobal.nNull, null);
	assert.equal(destGlobal.nUndef, undefined);
	assert.ok(Number.isNaN(destGlobal.nNaN));
	assert.equal(destGlobal.nInf, Number.POSITIVE_INFINITY);
	assert.equal(destGlobal.nNegInf, Number.NEGATIVE_INFINITY);
	assert.equal(Object.is(destGlobal.nNegZero, -0), true);
	assert.equal(destGlobal.big, 98765432101234567890n);
	assert.equal(destGlobal.sym, Symbol.for('stomp.test.sym'));
	assert.equal(destGlobal.date.toISOString(), '2026-01-02T03:04:05.000Z');
	assert.equal(destGlobal.regex.source, 'abc\\d+');
	assert.equal(destGlobal.regex.flags, 'gi');
	assert.equal(destGlobal.url.href, 'https://example.test/a?b=1#c');
	assert.ok(destGlobal.err instanceof TypeError);
	assert.equal(destGlobal.err.message, 'bad arg');
	assert.deepEqual(Array.from(destGlobal.u8), [10, 20, 30]);
	assert.equal(destGlobal.map.get('k'), 'v');
	assert.equal(destGlobal.set.has('two'), true);
	assert.equal(destGlobal.cyclic.self, destGlobal.cyclic);
	assert.equal(destGlobal.arr[2], destGlobal.arr);
	assert.equal(Object.getPrototypeOf(destGlobal.nullProto), null);
	assert.equal(destGlobal.nullProto.x, 7);
});

test('VirtualDOM escapes attributes on serialization and clones nested subtrees independently', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const box = doc.createElement('div');
	box.setAttribute('id', 'orig');
	box.setAttribute('title', 'a "q" & <tag>');
	const span = doc.createElement('span');
	span.textContent = '<script>&x</script>';
	box.appendChild(span);

	const html = box.outerHTML;
	assert.ok(html.includes('&quot;'));
	assert.ok(html.includes('&amp;'));
	assert.equal(html.includes('<script>'), false);

	const clone = box.cloneNode(true);
	clone.setAttribute('id', 'copy');
	clone.firstChild.textContent = 'mutated';
	assert.equal(box.getAttribute('id'), 'orig');
	assert.equal(span.textContent, '<script>&x</script>');
});
