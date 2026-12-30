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

test('FrameBridge dispose() isolates child frame dispose errors', () => {
	const source = read('src/vdom/FrameBridge.ts');
	const body = sliceAfter(
		source,
		'for (const child of this.childFrames.slice()) {',
		240,
	);
	assert.match(
		body,
		/try\s*\{\s*child\.dispose\(\);\s*\}\s*catch[\s\S]*this\.childFrames\.length = 0;/,
	);
});

test('ViewportHost dispose() isolates host overlay and child viewport dispose errors', () => {
	const source = read('src/vdom/ViewportHost.ts');
	const body = sliceAfter(
		source,
		'for (const overlay of Array.from(this.hostOverlays.values())) {',
		760,
	);
	assert.match(
		body,
		/try\s*\{\s*overlay\.dispose\(\);\s*\}\s*catch[\s\S]*this\.hostOverlays\.clear\(\);/,
	);
	assert.match(
		body,
		/for \(const child of this\.childViewports\.values\(\)\)\s*\{\s*try\s*\{\s*child\.dispose\(\);\s*\}\s*catch[\s\S]*this\.childViewports\.clear\(\);/,
	);
});
