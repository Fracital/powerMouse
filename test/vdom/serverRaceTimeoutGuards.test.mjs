import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 420) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('rewrites valueWithin clears timer via then handlers instead of finally()', () => {
	const source = read('src/server/rewrites.ts');
	const body = sliceAfter(source, 'function valueWithin<T>(', 360);
	assert.match(
		body,
		/const clearTimer = \(\) => clearTimeout\(timer\);\s*promise\.then\(clearTimer, clearTimer\);\s*return Promise\.race\(\[/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('serviceWorker media verdict race clears timer via then handlers instead of finally()', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(source, "if (message.op === 'media') {", 420);
	assert.match(
		body,
		/const clearMediaTimer = \(\) => clearTimeout\(mediaTimer\);\s*const mediaCall = ref\.rpc\.call\('mediaVerdict', message\.constraints\);\s*mediaCall\.then\(clearMediaTimer, clearMediaTimer\);/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('blocker settled clears timer via then handlers instead of finally()', () => {
	const source = read('src/server/blocker.ts');
	const body = sliceAfter(
		source,
		'const clearTimer = () => clearTimeout(timer);',
		200,
	);
	assert.match(
		body,
		/const clearTimer = \(\) => clearTimeout\(timer\);\s*pending\.then\(clearTimer, clearTimer\);\s*return Promise\.race\(\[pending, timeout\]\);/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});
