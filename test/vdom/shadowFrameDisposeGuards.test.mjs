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

test('ShadowFrame isolates inProcessRuntime and handle dispose errors', () => {
	const source = read('src/vdom/ShadowFrame.ts');
	const runtimeBody = sliceAfter(
		source,
		'this.unregisterSlotDeath = null;\n\t\tif (this.inProcessRuntime) {',
		280,
	);
	assert.match(
		runtimeBody,
		/try\s*\{\s*this\.inProcessRuntime\.dispose\(\);\s*\}\s*catch/,
	);
	const handleMatches = source.match(
		/try\s*\{\s*this\.handle\.dispose\(\);\s*\}\s*catch/g,
	);
	assert.equal(handleMatches?.length, 2);
});

test('ShadowFrame reset isolates child.dispose() errors before clearing children', () => {
	const source = read('src/vdom/ShadowFrame.ts');
	const body = sliceAfter(source, 'this.pendingWsHandoffs.clear();', 320);
	assert.match(
		body,
		/for \(const child of this\.children\.values\(\)\)\s*\{\s*try\s*\{\s*child\.dispose\(\);\s*\}\s*catch[\s\S]*this\.children\.clear\(\);/,
	);
});
