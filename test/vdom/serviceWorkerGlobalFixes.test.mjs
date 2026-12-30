import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('ServiceWorkerGlobal preloadOf handles cancel while preloadBody RPC is in flight', () => {
	const src = norm(
		readFileSync(
			resolve(root, 'src/inject/worker/modules/ServiceWorkerGlobal.ts'),
			'utf8',
		),
	);
	assert.ok(
		src.includes(
			'const stream = receiveBody(port); if (cancelled) { await stream.cancel(cancelReason); return; }',
		),
		'preloadOf must cancel incoming body stream when cancelled during preloadBody RPC',
	);
	assert.ok(
		src.includes(
			'cancel: (reason) => { cancelled = true; cancelReason = reason; return reader?.cancel(reason); }',
		),
		'preloadOf cancel callback must record cancelled state and reason',
	);
	assert.ok(
		src.includes('const chunk = await reader!.read(); if (cancelled) return;'),
		'preloadOf pull must skip enqueue/close when cancelled during read',
	);
});

test('ServiceWorkerGlobal fetch handler catches answerOf rejections and responds with error', () => {
	const src = norm(
		readFileSync(
			resolve(root, 'src/inject/worker/modules/ServiceWorkerGlobal.ts'),
			'utf8',
		),
	);
	assert.ok(
		src.includes(
			"rpc.call( 'respond', { event: init.id, answer: { kind: 'error', message } }, [], );",
		),
		'fetch RPC handler must send error response when answerOf rejects',
	);
	assert.ok(
		src.includes(
			"state.rejectHandled?.( withStack( new global.DOMException( 'The fetch was not handled.', 'NetworkError', ), ), );",
		),
		'fetch RPC handler must reject handled promise on answerOf rejection',
	);
});
