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

test('vdomWorker navigation reset isolates domBridge.dispose() before rejecting pending calls', () => {
	const source = read('src/vdom/vdomWorker.ts');
	const body = sliceAfter(
		source,
		'// Dispose the previous DOM bridge BEFORE rejecting in-flight fetches or',
		520,
	);
	assert.match(
		body,
		/try\s*\{\s*this\.domBridge\.dispose\(\);\s*\}\s*catch[\s\S]*this\.domBridge = null;[\s\S]*this\.pendingWebStoreCalls\.values\(\)/,
	);
});

test('ResumableRuntime subresource timeout isolates ctrl.abort() before reject()', () => {
	const source = read('src/vdom/ResumableRuntime.ts');
	const body = sliceAfter(source, 'timedOut = true;', 240);
	assert.match(
		body,
		/try\s*\{\s*ctrl\.abort\(\);\s*\}\s*catch[\s\S]*reject\(new Error\('subresource timeout'\)\);/,
	);
});
