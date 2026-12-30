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

test('controller index.ts guards activated(current) race against late rejection', () => {
	const source = read('src/controller/index.ts');
	const body = sliceAfter(source, 'const ready = activated(current);', 200);
	assert.match(
		body,
		/const ready = activated\(current\);\s*ready\.catch\(\(\) => \{\}\);\s*await Promise\.race\(\[/,
	);
});

test('controller index.ts clears SITE_ANSWER_MS timer when asked settles first', () => {
	const source = read('src/controller/index.ts');
	const body = sliceAfter(source, 'const clearWaitTimer = () => {', 400);
	assert.match(body, /asked\.then\(clearWaitTimer, clearWaitTimer\);/);
	assert.match(body, /waitTimer = setTimeout\(/);
});
