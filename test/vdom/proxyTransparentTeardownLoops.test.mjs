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

test('proxyTunnel closeAll() isolates stream close errors and clears map', () => {
	const source = read('src/transport/proxyTunnel.ts');
	const body = sliceAfter(source, 'const closeAll = () => {', 260);
	assert.match(
		body,
		/for \(const st of streams\.values\(\)\)\s*\{\s*try\s*\{\s*closeStream\(st\);\s*\}\s*catch[\s\S]*streams\.clear\(\);/,
	);
});

test('transparentHttp #dropSocket() isolates abortCleanup errors', () => {
	const source = read('src/transport/transparentHttp.ts');
	const body = sliceAfter(
		source,
		'for (const stream of this.#streams.values()) {',
		240,
	);
	assert.match(body, /try\s*\{\s*stream\.abortCleanup\?\.\(\);\s*\}\s*catch/);
});
