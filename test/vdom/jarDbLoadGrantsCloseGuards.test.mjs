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

test('jarDB isolates evicted port abort and close errors', () => {
	const source = read('src/server/jarDB.ts');
	const body = sliceAfter(
		source,
		'if (this.#ports.length > JAR_PORTS_KEPT) {',
		320,
	);
	assert.match(body, /try\s*\{\s*evicted\.ac\.abort\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*evicted\.jar\.port\.close\(\);\s*\}\s*catch/);
});

test('loadGrants isolates port.close() before deleting channel entry', () => {
	const source = read('src/server/loadGrants.ts');
	const body = sliceAfter(source, 'if (event.data === null) {', 560);
	assert.match(
		body,
		/port\.onmessage = null;\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*channels\.delete\(client\);/,
	);
	assert.match(
		body,
		/catch\s*\{\s*port\.onmessage = null;\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*channels\.delete\(client\);/,
	);
});
