import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 360) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('VirtualEventSource close() clears abortController and isolates abort errors', () => {
	const source = read('src/vdom/WorkerGraphicsMediaApis.ts');
	const body = sliceAfter(source, 'if (this._abortController) {', 280);
	assert.match(
		body,
		/const ac = this\._abortController;\s*this\._abortController = null;\s*try\s*\{\s*ac\.abort\(\);\s*\}\s*catch[\s\S]*this\._notifyCloseOnce\(\);/,
	);
});

test('cache.ts stream pull isolates controller.close() on already closed stream', () => {
	const source = read('src/server/cache.ts');
	const body = sliceAfter(source, 'if (chunk.done) {', 420);
	assert.match(body, /try\s*\{\s*controller\.close\(\);\s*\}\s*catch/);
});
