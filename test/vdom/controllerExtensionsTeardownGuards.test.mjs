import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 420) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('extensions #drop() isolates background stop, offscreen remove, and bus close', () => {
	const source = read('src/controller/extensions.ts');
	const body = sliceAfter(source, '#drop(ext: HubExtension) {', 460);
	assert.match(body, /try\s*\{\s*this\.#stopBackground\(ext\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*ext\.offscreen\?\.remove\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*ext\.bus\?\.close\(\);\s*\}\s*catch/);
	assert.match(body, /this\.#extensions\.delete\(ext\.info\.id\);/);
});

test('extensions frame load waits clear timer and remove load listener', () => {
	const source = read('src/controller/extensions.ts');
	const matches = source.match(
		/const finish = \(\) => \{\s*clearTimeout\(timer\);\s*frame\.removeEventListener\('load', finish\);\s*resolve\(\);\s*\};/g,
	);
	assert.equal(matches?.length, 2);
});
