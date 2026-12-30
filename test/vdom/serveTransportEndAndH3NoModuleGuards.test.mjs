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

test('serveTransport end() isolates close(1001) before clearing socket.onmessage', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(source, 'function end() {', 240);
	assert.match(
		body,
		/try\s*\{\s*close\(1001, ''\);\s*\}\s*catch[\s\S]*socket\.onmessage = null;/,
	);
});

test('h3Thread connect() isolates port.close() when module is missing', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(source, 'if (!module) {', 200);
	assert.match(
		body,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*throw new Error\('stomp-h3 is not loaded'\);/,
	);
});
