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

test('serveTransport UDP close() isolates port.close() before writer.close()', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(source, 'const close = (reason?: string) => {', 300);
	assert.match(
		body,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*writer\.close\(\)\.catch\(\(\) => \{\}\);/,
	);
});

test('serveTransport UDP close message isolates port.close() and clears flushTimer', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(source, "} else if (data.type === 'close') {", 820);
	assert.match(
		body,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*clearTimeout\(flushTimer\);[\s\S]*flushTimer = setTimeout\(finish, CLOSE_FLUSH_MS\);/,
	);
});
