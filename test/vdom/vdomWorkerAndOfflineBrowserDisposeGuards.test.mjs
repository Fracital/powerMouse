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

test('vdomWorker isolates realm, doc, and domBridge dispose() during reset and teardown', () => {
	const source = read('src/vdom/vdomWorker.ts');
	const resetBody = sliceAfter(source, 'this.wsEventListeners.clear();', 420);
	assert.match(
		resetBody,
		/try\s*\{\s*this\.realm\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.doc\.dispose\(\);\s*\}\s*catch/,
	);
	const disposeIdx = source.lastIndexOf('this.returnToRemoteEmitted = false;');
	assert.notEqual(disposeIdx, -1, 'missing dispose marker');
	const disposeBody = source.slice(disposeIdx, disposeIdx + 760);
	assert.match(
		disposeBody,
		/try\s*\{\s*this\.domBridge\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.doc\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.realm\.dispose\(\);\s*\}\s*catch/,
	);
});

test('OfflineBrowser dispose() isolates abortController.abort() and document.dispose()', () => {
	const source = read('src/vdom/OfflineBrowser.ts');
	const body = sliceAfter(source, 'dispose() {', 320);
	assert.match(
		body,
		/try\s*\{\s*abortController\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*document\.dispose\(\);\s*\}\s*catch[\s\S]*loadedCssUrls\.clear\(\);/,
	);
});
