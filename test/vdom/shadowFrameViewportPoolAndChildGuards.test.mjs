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

test('ShadowFrame dispose() isolates viewport.dispose() and pool.dispose()', () => {
	const source = read('src/vdom/ShadowFrame.ts');
	const idx = source.lastIndexOf('this.clearAssetBlobCache();');
	assert.notEqual(idx, -1, 'missing clearAssetBlobCache marker');
	const body = source.slice(idx, idx + 340);
	assert.match(
		body,
		/try\s*\{\s*this\.viewport\.dispose\(\);\s*\}\s*catch[\s\S]*if\s*\(this\.ownsPool\)\s*\{\s*try\s*\{\s*this\.pool\.dispose\(\);\s*\}\s*catch/,
	);
});

test('ShadowFrame isolates old child dispose and childHandle.dispose() before viewport unmount', () => {
	const source = read('src/vdom/ShadowFrame.ts');
	const replaceBody = sliceAfter(
		source,
		'if (this.children.has(nodeId)) {',
		240,
	);
	assert.match(
		replaceBody,
		/try\s*\{\s*this\.children\.get\(nodeId\)!\.dispose\(\);\s*\}\s*catch[\s\S]*this\.children\.delete\(nodeId\);/,
	);
	const unmountBody = sliceAfter(source, 'removeChildListener = null;', 260);
	assert.match(
		unmountBody,
		/try\s*\{\s*childHandle\.dispose\(\);\s*\}\s*catch[\s\S]*this\.viewport\.unmountChildViewport\(nodeId\);/,
	);
});
