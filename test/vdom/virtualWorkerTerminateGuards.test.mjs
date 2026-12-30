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

test('VirtualWorker terminate() isolates executor terminate and realm dispose errors', () => {
	const source = read('src/realm/mdnIndexedDbAndWorkers.ts');
	const body = sliceAfter(source, 'if (this.#executorHandle) {', 520);
	assert.match(
		body,
		/try\s*\{\s*this\.#executorHandle\.terminate\(\);\s*\}\s*catch[\s\S]*finally\s*\{\s*this\.#executorHandle = null;\s*\}/,
	);
	assert.match(
		body,
		/if \(this\.#realm\)\s*\{\s*try\s*\{\s*this\.#realm\.dispose\(\);\s*\}\s*catch[\s\S]*finally\s*\{\s*this\.#realm = null;\s*\}/,
	);
});

test('VirtualWorker late executor resolution isolates handle.terminate() errors', () => {
	const source = read('src/realm/mdnIndexedDbAndWorkers.ts');
	const body = sliceAfter(source, '.then((handle) => {', 260);
	assert.match(
		body,
		/if \(this\.#terminated\)\s*\{\s*try\s*\{\s*handle\?\.terminate\(\);\s*\}\s*catch/,
	);
});
