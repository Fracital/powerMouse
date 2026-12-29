import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('DOM XMLHttpRequest guards #onHeaders, reader loop, and #onDone against abort during flight', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/XMLHttpRequest.ts'),
		'utf8',
	);

	const fetchStart = src.indexOf('.routedFetch(url, init)');
	assert.ok(fetchStart > 0, 'expected routedFetch(url, init) call');
	const fetchSlice = src.slice(fetchStart, fetchStart + 3200);
	const flat = (s) => s.replace(/\s+/g, ' ');

	const onHeadersAt = fetchSlice.indexOf('this.#onHeaders(');
	const readerAt = fetchSlice.indexOf(
		'const reader = response.body.getReader()',
	);
	const loopReadAt = fetchSlice.indexOf('await reader.read()');
	const progressAt = fetchSlice.indexOf("new ProgressEvent('progress'");
	const onDoneAt = fetchSlice.indexOf('this.#onDone(undefined');
	assert.ok(
		onHeadersAt > 0 &&
			readerAt > onHeadersAt &&
			loopReadAt > readerAt &&
			progressAt > loopReadAt &&
			onDoneAt > progressAt,
		'expected #onHeaders -> getReader -> read -> progress -> #onDone sequence',
	);

	const guard = 'generation !== this.#generation || this.#abort.signal.aborted';
	assert.ok(
		flat(fetchSlice.slice(0, onHeadersAt)).includes(guard),
		'must guard before #onHeaders when aborted or re-opened',
	);
	assert.ok(
		flat(fetchSlice.slice(0, onHeadersAt)).includes(
			'response.body?.cancel().catch(() => {})',
		),
		'must cancel response.body when dropping an aborted or timed-out response',
	);
	assert.ok(
		flat(fetchSlice.slice(onHeadersAt, readerAt)).includes(guard),
		'must guard after #onHeaders in case a readystatechange listener aborted or re-opened',
	);
	assert.ok(
		flat(fetchSlice.slice(loopReadAt, progressAt)).includes(guard),
		'must guard after reader.read() against abort',
	);
	assert.ok(
		flat(fetchSlice.slice(progressAt, onDoneAt)).includes(guard),
		'must guard after progress dispatch against abort or re-open',
	);
});
