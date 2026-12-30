import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 500) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('wispWebTransport timeout() clears timer via then handlers instead of finally()', () => {
	const source = read('src/transport/wispWebTransport.ts');
	const body = sliceAfter(source, 'function timeout<T>(', 420);
	assert.match(
		body,
		/const clearTimer = \(\) => clearTimeout\(timer\);\s*promise\.then\(clearTimer, clearTimer\);\s*return Promise\.race\(\[/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});

test('TransportWorker init() clears timer via then handlers instead of finally()', () => {
	const source = read('src/transport/TransportWorker.ts');
	const body = sliceAfter(
		source,
		"const initCall = this.#rpc.call('init',",
		260,
	);
	assert.match(
		body,
		/const clearTimer = \(\) => clearTimeout\(timer\);\s*initCall\.then\(clearTimer, clearTimer\);\s*return Promise\.race\(\[initCall, this\.#failed, timeout\]\);/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});
