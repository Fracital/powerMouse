import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 320) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('StompController #retire() and port close isolate rpc.abort()', () => {
	const source = read('src/controller/index.ts');
	const retireBody = sliceAfter(source, '#retire() {', 460);
	assert.match(
		retireBody,
		/try\s*\{\s*this\.#rpc\?\.abort\('Service worker replaced'\);\s*\}\s*catch[\s\S]*this\.#linger\(/,
	);
	const closeBody = sliceAfter(source, 'if (this.#port !== port) return;', 260);
	assert.match(
		closeBody,
		/try\s*\{\s*rpc\.abort\('Service worker port closed'\);\s*\}\s*catch[\s\S]*this\.#settleTaken\(\);/,
	);
});

test('StompController startServiceWorker and stopServiceWorker isolate terminate()', () => {
	const source = read('src/controller/index.ts');
	const body = sliceAfter(
		source,
		'stopServiceWorker: async ({ id }) => {',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*this\.#serviceWorkers\.get\(id\)\?\.terminate\(\);\s*\}\s*catch[\s\S]*this\.#serviceWorkers\.delete\(id\);/,
	);
});
