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

test('WorkerPlatformApis dispose() isolates synchronous audio context close errors', () => {
	const source = read('src/vdom/WorkerPlatformApis.ts');
	const body = sliceAfter(source, 'if (activeAudioContexts) {', 380);
	assert.match(
		body,
		/for \(const ctx of Array\.from\(activeAudioContexts\)\)\s*\{\s*try\s*\{\s*const result = ctx\.close\(\);[\s\S]*result\.catch\(\(\) => \{\}\);[\s\S]*\}\s*catch[\s\S]*activeAudioContexts\.clear\(\);/,
	);
});

test('wsHandoff close() isolates fallbackEntry close errors', () => {
	const source = read('src/vdom/wsHandoff.ts');
	const closeBody = sliceAfter(
		source,
		'const close = (code?: number, reason?: string): void => {',
		320,
	);
	assert.match(
		closeBody,
		/if \(fallbackEntry\)\s*\{\s*try\s*\{\s*fallbackEntry\.close\(code, reason\);\s*\}\s*catch/,
	);
});
