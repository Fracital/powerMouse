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

test('site.ts closeAll() isolates port and BroadcastChannel close errors', () => {
	const source = read('src/controller/site.ts');
	const body = sliceAfter(source, 'const closeAll = () => {', 550);
	assert.match(body, /try\s*\{\s*port\.close\(\);\s*\}\s*catch/);
	assert.match(
		body,
		/for \(const bus of buses\.values\(\)\)\s*\{\s*bus\.onmessage = null;\s*try\s*\{\s*bus\.close\(\);\s*\}\s*catch[\s\S]*buses\.clear\(\);/,
	);
});

test('mediaVerdict stopTracks() isolates per-track stop errors', () => {
	const source = read('src/controller/mediaVerdict.ts');
	const body = sliceAfter(source, 'function stopTracks(', 260);
	assert.match(body, /try\s*\{\s*tracks\[i\]\.stop\(\);\s*\}\s*catch/);
});

test('extensions popup close() isolates close listeners and clears #close', () => {
	const source = read('src/controller/extensions.ts');
	const body = sliceAfter(source, 'for (const listener of this.#close)', 220);
	assert.match(body, /try\s*\{\s*listener\(\);\s*\}\s*catch/);
	assert.match(body, /this\.#close\.clear\(\);/);
});
