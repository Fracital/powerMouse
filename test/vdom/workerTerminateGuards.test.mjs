import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 400) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('ShardedTransport guards worker.terminate on close', () => {
	const source = read('src/transport/ShardedTransport.ts');
	const body = sliceAfter(source, 'close(instance?: number) {', 300);
	assert.match(body, /try\s*\{\s*this\.#worker\.terminate\(\);\s*\}\s*catch/);
});

test('TransportWorker guards worker.terminate', () => {
	const source = read('src/transport/TransportWorker.ts');
	const body = sliceAfter(source, 'terminate() {', 250);
	assert.match(body, /try\s*\{\s*this\.#worker\.terminate\(\);\s*\}\s*catch/);
});

test('isolationProbe guards worker.terminate', () => {
	const source = read('src/controller/isolationProbe.ts');
	const body = sliceAfter(source, 'function done(isolated:', 350);
	assert.match(body, /try\s*\{\s*worker\.terminate\(\);\s*\}\s*catch/);
});

test('controller index.ts guards service worker termination loop', () => {
	const source = read('src/controller/index.ts');
	const body = sliceAfter(source, 'this.#closeShadowBlocker();', 300);
	assert.match(
		body,
		/for \(const worker of this\.#serviceWorkers\.values\(\)\)\s*\{\s*try\s*\{\s*worker\.terminate\(\);\s*\}\s*catch/,
	);
});
