import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('rtc connection guards TransportStream port.postMessage on close/send', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/rtc/connection.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'if (this.#closed) {', 1400);
	assert.match(body, /try\s*\{\s*port\.postMessage\(\{ type: 'close' \}\);/);
	assert.match(body, /try\s*\{\s*this\.#port\.postMessage\(\{ type: 'data'/);
	assert.match(body, /try\s*\{\s*this\.#port\.postMessage\(\{ type: 'close'/);
});

test('direct rewriteWorker cleans up pending entry if postMessage throws', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/direct/rewriteWorker.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const copy = bytes.slice();', 300);
	assert.match(body, /slot\.worker\.postMessage\(/);
	assert.match(body, /slot\.pending\.delete\(k\);/);
	assert.match(body, /reject\(err\);/);
});
