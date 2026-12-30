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

test('VirtualTransformStreamDefaultController terminate() isolates _readableController.close()', () => {
	const source = read('src/realm/mdnStreamsCrypto.ts');
	const body = sliceAfter(source, 'terminate(): void {', 260);
	assert.match(
		body,
		/try\s*\{\s*this\._readableController\.close\(\);\s*\}\s*catch[\s\S]*this\._writableError\(/,
	);
});

test('VirtualTransformStream close() isolates readableController.close() after flush()', () => {
	const source = read('src/realm/mdnStreamsCrypto.ts');
	const body = sliceAfter(
		source,
		'await transformer.flush(transformController);',
		220,
	);
	assert.match(body, /try\s*\{\s*readableController\.close\(\);\s*\}\s*catch/);
});
