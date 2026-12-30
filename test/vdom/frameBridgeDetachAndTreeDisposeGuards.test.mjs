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

test('FrameBridge detachPort() isolates removeEventListener, port.close(), and proxy.close()', () => {
	const source = read('src/vdom/FrameBridge.ts');
	const body = sliceAfter(source, 'detachPort(peerId: string): boolean {', 680);
	assert.match(
		body,
		/try\s*\{[\s\S]*entry\.port\.removeEventListener\('message', entry\.handler\);[\s\S]*\}\s*catch[\s\S]*try\s*\{\s*entry\.port\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*entry\.proxy\.close\(\);\s*\}\s*catch/,
	);
});

test('FrameBridge removeRecursive() isolates frame.dispose() across tree teardown', () => {
	const source = read('src/vdom/FrameBridge.ts');
	const body = sliceAfter(
		source,
		'const removeRecursive = (frame: VirtualFrameProxy): void => {',
		280,
	);
	assert.match(body, /try\s*\{\s*frame\.dispose\(\);\s*\}\s*catch/);
});
