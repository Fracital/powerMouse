import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('StompController skips aborted requests and cancels late or streaming bodies on abort', () => {
	const src = readFileSync(resolve(root, 'src/controller/index.ts'), 'utf8');

	const reqStart = src.indexOf('const reqPromise = activeTransport.request(');
	assert.ok(reqStart > 0, 'expected activeTransport.request call');
	const preReq = src.slice(Math.max(0, reqStart - 80), reqStart);
	assert.ok(
		preReq.includes('if (signal?.aborted) throw makeAbortError();'),
		'must skip activeTransport.request when signal is already aborted',
	);
	const reqSlice = src.slice(reqStart, reqStart + 1000);
	assert.ok(
		reqSlice.includes('if (aborted)') &&
			reqSlice.includes('val.body.cancel().catch(() => {})'),
		'must cancel ReadableStream body when reqPromise resolves after abort',
	);

	const streamStart = src.indexOf('if (res.body instanceof ReadableStream) {');
	assert.ok(streamStart > 0, 'expected ReadableStream body handling');
	const streamSlice = src.slice(streamStart, streamStart + 1600);
	assert.ok(
		streamSlice.indexOf('if (signal.aborted)') > 0 &&
			streamSlice.indexOf('stream.getReader()') >
				streamSlice.indexOf('if (signal.aborted)'),
		'must check signal.aborted before locking stream',
	);
	assert.ok(
		streamSlice.includes('reader.cancel().catch(() => {})'),
		'must cancel via reader on abort instead of calling stream.cancel() on a locked stream',
	);
	assert.equal(
		streamSlice.includes('new Response(stream).arrayBuffer()'),
		false,
		'must not lock stream via new Response(stream).arrayBuffer() on the abortable path',
	);
});
