import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('worker XMLHttpRequest guards #onHeaders and #onDone against abort during flight', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/worker/modules/XMLHttpRequest.ts'),
		'utf8',
	);

	const fetchStart = src.indexOf('fetch(url, init)');
	assert.ok(fetchStart > 0, 'expected fetch(url, init) call');
	const fetchSlice = src.slice(fetchStart, fetchStart + 1200);
	const flat = (s) => s.replace(/\s+/g, ' ');

	const onHeadersAt = fetchSlice.indexOf('this.#onHeaders(');
	const arrayBufferAt = fetchSlice.indexOf('await response.arrayBuffer()');
	const onDoneAt = fetchSlice.indexOf('this.#onDone(undefined');
	assert.ok(
		onHeadersAt > 0 && arrayBufferAt > onHeadersAt && onDoneAt > arrayBufferAt,
		'expected #onHeaders -> arrayBuffer -> #onDone sequence',
	);

	assert.ok(
		flat(fetchSlice.slice(0, onHeadersAt)).includes(
			'generation !== this.#generation || this.#abort.signal.aborted',
		),
		'must guard before #onHeaders when aborted or re-opened',
	);
	assert.ok(
		flat(fetchSlice.slice(onHeadersAt, arrayBufferAt)).includes(
			'generation !== this.#generation || this.#abort.signal.aborted',
		),
		'must guard after #onHeaders in case a readystatechange listener aborted or re-opened',
	);
	assert.ok(
		flat(fetchSlice.slice(arrayBufferAt, onDoneAt)).includes(
			'generation !== this.#generation || this.#abort.signal.aborted',
		),
		'must guard before #onDone when aborted or re-opened during body read',
	);
	assert.ok(
		flat(fetchSlice.slice(0, onHeadersAt)).includes(
			'response.body?.cancel().catch(() => {})',
		),
		'must cancel response.body when ignoring a timed-out or aborted response',
	);
});
