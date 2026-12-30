import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 350) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('bareClient WebSocket writable race handles late send failure after ended wins', () => {
	const source = read('src/inject/bareClient.ts');
	const body = sliceAfter(
		source,
		'const left = send(own, socket, chunk);',
		300,
	);
	assert.match(
		body,
		/const sent = left\.then\(\(ok\) => \{\s*if \(!ok\) throw networkError\('The WebSocket connection failed\.'\);\s*\}\);\s*sent\.catch\(\(\) => \{\}\);\s*return Promise\.race\(\[sent, ended\]\);/,
	);
});
