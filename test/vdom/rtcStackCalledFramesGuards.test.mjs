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

test('rtcStack template() isolates probe.close() and workerPost errors', () => {
	const source = read('src/inject/dom/rtcStack.ts');
	const body = sliceAfter(source, 'const template = (sdp: string) => {', 360);
	assert.match(body, /try\s*\{\s*probe\.close\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*Reflect\.apply\(workerPost, started,/);
});

test('calledFrames shownOn() isolates closing the previous port', () => {
	const source = read('src/inject/dom/calledFrames.ts');
	const body = sliceAfter(
		source,
		'const shownOn = (element: Element, kid: Kid, port: MessagePort) => {',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*kid\.port\?\.close\(\);\s*\}\s*catch[\s\S]*kid\.port = port;/,
	);
});
