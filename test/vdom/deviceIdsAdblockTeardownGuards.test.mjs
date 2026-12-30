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

test('deviceIds devicechange handler catches Promise.all rejections', () => {
	const source = read('src/inject/dom/deviceIds.ts');
	const body = sliceAfter(source, 'void Promise.all([before, last])', 280);
	assert.match(body, /\.catch\(\(\) => \{\}\);/);
});

test('Adblock onHide isolates replacer, observer, and port close errors', () => {
	const source = read('src/inject/dom/modules/Adblock.ts');
	const body = sliceAfter(source, 'const onHide = (event: Event) => {', 560);
	assert.match(body, /try\s*\{\s*replacer\?\.destroy\(\);\s*\}\s*catch/);
	assert.match(
		body,
		/try\s*\{\s*closing\.postMessage\(\{ type: 'close' \}\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/try\s*\{\s*closing\.onmessage = null;\s*closing\.close\(\);\s*\}\s*catch/,
	);
});
