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

test('WorkerGraphicsMediaApis dispose() isolates synchronous audio context close errors', () => {
	const source = read('src/vdom/WorkerGraphicsMediaApis.ts');
	const body = sliceAfter(
		source,
		'for (const ctx of Array.from(activeAudioContexts)) {',
		340,
	);
	assert.match(
		body,
		/try\s*\{\s*const result = ctx\.close\(\);[\s\S]*result\.catch\(\(\) => \{\}\);[\s\S]*\}\s*catch[\s\S]*activeAudioContexts\.clear\(\);/,
	);
});

test('WorkerGraphicsMediaApis dispose() isolates media source teardown errors', () => {
	const source = read('src/vdom/WorkerGraphicsMediaApis.ts');
	const body = sliceAfter(
		source,
		'for (const ms of activeMediaSources) {',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*ms\._disposeBridge\(\);\s*\}\s*catch[\s\S]*activeMediaSources\.clear\(\);/,
	);
});
