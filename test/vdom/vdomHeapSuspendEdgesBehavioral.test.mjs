import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHeapSuspend() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { suspendHeap, resumeHeap, SSR_NODE_ID_ATTR, SYM_CLOSURE, STOMP_FN_TABLE_KEY } from './src/vdom/HeapSuspend';
				export { VirtualDocument } from './src/vdom/VirtualDOM';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('HeapSuspend round-trips null-proto, Error, ArrayBuffer, Symbol.for, DOM refs, and skips baseline keys', async () => {
	const { suspendHeap, resumeHeap, SSR_NODE_ID_ATTR, VirtualDocument } =
		await loadHeapSuspend();

	const doc1 = new VirtualDocument();
	doc1
		.appendChild(doc1.createElement('html'))
		.appendChild(doc1.createElement('body'));
	const btn1 = doc1.createElement('button');
	doc1.body.appendChild(btn1);
	const nodeId = String(btn1.nodeId);

	const nullProto = Object.create(null);
	nullProto.answer = 42;

	const cyclicArr = [1];
	cyclicArr.push(cyclicArr);

	const buf = new ArrayBuffer(4);
	new Uint8Array(buf).set([10, 20, 30, 40]);

	const global1 = {
		skipped: 'baseline',
		undef: undefined,
		negInf: Number.NEGATIVE_INFINITY,
		sym: Symbol.for('stomp.test.sym'),
		nullProto,
		err: new TypeError('bad input'),
		buf,
		cyclicArr,
		docRef: doc1,
		btnRef: btn1,
	};
	global1.winRef = global1;

	const snapshot = suspendHeap({
		globalObject: global1,
		document: doc1,
		baselineGlobalKeys: new Set(['skipped']),
	});
	assert.equal('skipped' in snapshot.globals, false);
	assert.equal(snapshot.truncated, undefined);

	const doc2 = new VirtualDocument();
	doc2
		.appendChild(doc2.createElement('html'))
		.appendChild(doc2.createElement('body'));
	const btn2 = doc2.createElement('button');
	btn2.setAttribute(SSR_NODE_ID_ATTR, nodeId);
	doc2.body.appendChild(btn2);

	const global2 = {};
	resumeHeap({
		globalObject: global2,
		document: doc2,
		evalInRealm: (code) => (0, eval)(code),
		heap: snapshot,
	});

	assert.equal('skipped' in global2, false);
	assert.equal('undef' in global2, true);
	assert.equal(global2.undef, undefined);
	assert.equal(global2.negInf, Number.NEGATIVE_INFINITY);
	assert.equal(global2.sym, Symbol.for('stomp.test.sym'));
	assert.equal(Object.getPrototypeOf(global2.nullProto), null);
	assert.equal(global2.nullProto.answer, 42);
	assert.equal(global2.err.name, 'TypeError');
	assert.equal(global2.err.message, 'bad input');
	assert.deepEqual([...new Uint8Array(global2.buf)], [10, 20, 30, 40]);
	assert.equal(global2.cyclicArr[0], 1);
	assert.equal(global2.cyclicArr[1], global2.cyclicArr);
	assert.equal(global2.docRef, doc2);
	assert.equal(global2.winRef, global2);
	assert.equal(global2.btnRef, btn2);
});

test('HeapSuspend tracks pending timer remainingMs and sets truncated when maxObjects is exceeded', async () => {
	const { suspendHeap, SYM_CLOSURE, STOMP_FN_TABLE_KEY, VirtualDocument } =
		await loadHeapSuspend();

	const doc1 = new VirtualDocument();
	const cb1 = () => {};
	cb1[SYM_CLOSURE] = { fnId: 'fn_t1', scope: null };
	const cb2 = () => {};
	cb2[SYM_CLOSURE] = { fnId: 'fn_t2', scope: null };
	const snapshot = suspendHeap({
		globalObject: {
			a: { x: 1 },
			b: { x: 2 },
			c: { x: 3 },
			[STOMP_FN_TABLE_KEY]: { fn_t1: cb1, fn_t2: cb2 },
		},
		document: doc1,
		baselineGlobalKeys: new Set(),
		pendingTimers: [
			{
				id: 1,
				kind: 'timeout',
				delayMs: 500,
				scheduledAt: 1000,
				callback: cb1,
				args: ['hello', 7],
			},
			{
				id: 2,
				kind: 'interval',
				delayMs: 100,
				scheduledAt: 1000,
				callback: cb2,
				args: [],
			},
		],
		now: 1200,
	});

	assert.equal(snapshot.timers.length, 2);
	assert.equal(snapshot.timers[0].remainingMs, 300);
	assert.equal(snapshot.timers[1].remainingMs, 0);

	const truncated = suspendHeap({
		globalObject: {
			o1: { v: 1 },
			o2: { v: 2 },
			o3: { v: 3 },
			o4: { v: 4 },
		},
		document: doc1,
		baselineGlobalKeys: new Set(),
		maxObjects: 2,
	});
	assert.equal(truncated.truncated, true);
});
