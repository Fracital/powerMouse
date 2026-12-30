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

test('called.ts close() isolates abort, postMessage, and port.close()', () => {
	const source = read('src/server/called.ts');
	const body = sliceAfter(source, 'const close = () => {', 400);
	assert.match(
		body,
		/try\s*\{\s*abort\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*port\.postMessage\(\{ gone: true \}\);\s*\}\s*catch[\s\S]*try\s*\{\s*port\.close\(\);\s*\}\s*catch/,
	);
});

test('orb.ts pull() isolates controller.close() when activeReader is absent', () => {
	const source = read('src/server/orb.ts');
	const body = sliceAfter(source, 'const current = activeReader;', 220);
	assert.match(body, /try\s*\{\s*controller\.close\(\);\s*\}\s*catch/);
});
