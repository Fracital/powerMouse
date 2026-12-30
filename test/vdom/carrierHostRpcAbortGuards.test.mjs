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

test('carrierHost isolates rpc.abort() before closing watch and client ports on drop', () => {
	const source = read('src/transport/carrierHost.ts');
	const body = sliceAfter(
		source,
		'if (!client.left) leave(client, pool);',
		320,
	);
	assert.match(
		body,
		/try\s*\{\s*rpc\.abort\('the page is gone'\);\s*\}\s*catch[\s\S]*try\s*\{\s*client\.watch\?\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*client\.port\.close\(\);\s*\}\s*catch/,
	);
});

test('carrierHost isolates rpc.abort() inside FORGET_MS sweep loop', () => {
	const source = read('src/transport/carrierHost.ts');
	const body = sliceAfter(source, 'if (silent >= FORGET_MS) {', 320);
	assert.match(
		body,
		/try\s*\{\s*rpc\.abort\('the page is gone'\);\s*\}\s*catch[\s\S]*try\s*\{\s*client\.watch\?\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*client\.port\.close\(\);\s*\}\s*catch/,
	);
});
