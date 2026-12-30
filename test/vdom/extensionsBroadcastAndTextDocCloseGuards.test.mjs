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

test('extensions registry #broadcast() isolates bus.close() inside loop finally', () => {
	const source = read('src/server/extensions/registry.ts');
	const body = sliceAfter(
		source,
		'#broadcast(id: string, message: unknown)',
		400,
	);
	assert.match(
		body,
		/finally\s*\{\s*try\s*\{\s*bus\?\.close\(\);\s*\}\s*catch/,
	);
});

test('extensions textDocument isolates controller.close() on stream end', () => {
	const source = read('src/server/extensions/textDocument.ts');
	const body = sliceAfter(source, 'TAIL_BYTES[kind].slice(),', 200);
	assert.match(body, /try\s*\{\s*controller\.close\(\);\s*\}\s*catch/);
});
