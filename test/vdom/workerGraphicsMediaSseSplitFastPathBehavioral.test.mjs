import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const src = fs.readFileSync(
	path.resolve('src/vdom/WorkerGraphicsMediaApis.ts'),
	'utf8',
);

const needle = 'const lines =';
const idx = src.indexOf(
	"buffer.indexOf('\\r') === -1",
	src.indexOf('this._dispatchSseEvent(type, payload);'),
);
assert.ok(idx > 0, 'SSE split fast path not found');
const lineStart = src.lastIndexOf(needle, idx);
const lineEnd = src.indexOf(';', idx);
assert.ok(lineStart > 0 && lineEnd > lineStart, 'SSE split statement bounds');
const stmt = src.slice(lineStart, lineEnd + 1);

const splitFast = new Function('buffer', `${stmt} return lines;`);
const splitRef = (buffer) => buffer.split(/\r\n|\r|\n/);

test('WorkerGraphicsMediaApis SSE line split matches regex split across line endings', () => {
	const cases = [
		'',
		'data: partial',
		'\n',
		'\r',
		'\r\n',
		'event: ping\ndata: 1\n\ndata: tail',
		'event: ping\r\ndata: 1\r\n\r\ndata: tail',
		'event: ping\rdata: 1\r\rdata: tail',
		'event: a\ndata: 1\r\ndata: 2\rdata: 3\n\npartial',
		'data: {"id":1,"msg":"hello"}\n\n'.repeat(50) + 'data: end',
	];
	for (const input of cases) {
		assert.deepEqual(splitFast(input), splitRef(input));
	}
});

test('WorkerGraphicsMediaApis SSE line split preserves pop() trailing buffer behavior', () => {
	const lfLines = splitFast('data: one\ndata: two\npartial');
	const lfTail = lfLines.pop() ?? '';
	assert.deepEqual(lfLines, ['data: one', 'data: two']);
	assert.equal(lfTail, 'partial');

	const crlfLines = splitFast('data: one\r\ndata: two\r\n');
	const crlfTail = crlfLines.pop() ?? '';
	assert.deepEqual(crlfLines, ['data: one', 'data: two']);
	assert.equal(crlfTail, '');
});
