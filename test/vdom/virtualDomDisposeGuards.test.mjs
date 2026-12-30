import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 600) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('VirtualDocument dispose() isolates template owner doc dispose errors', () => {
	const source = read('src/vdom/VirtualDOM.ts');
	const body = sliceAfter(source, 'if (this._templateContentsOwnerDoc) {', 280);
	assert.match(
		body,
		/try\s*\{\s*this\._templateContentsOwnerDoc\.dispose\(\);\s*\}\s*catch[\s\S]*this\._templateContentsOwnerDoc = null;/,
	);
});

test('VirtualDocument dispose() isolates document and node observer disconnect errors', () => {
	const source = read('src/vdom/VirtualDOM.ts');
	const body = sliceAfter(source, 'if (this._observers) {', 640);
	assert.match(
		body,
		/for \(const reg of this\._observers\.slice\(\)\)\s*\{\s*try\s*\{\s*reg\.observer\.disconnect\(\);\s*\}\s*catch[\s\S]*this\._observers = null;/,
	);
	assert.match(
		body,
		/for \(const reg of node\._observers\.slice\(\)\)\s*\{\s*try\s*\{\s*reg\.observer\.disconnect\(\);\s*\}\s*catch[\s\S]*node\._observers = null;/,
	);
});
