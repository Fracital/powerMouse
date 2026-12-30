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

test('demo syncRelay isolates stream.destroy() in WispConnection teardown loop', () => {
	const source = read('demo/syncRelay.js');
	const body = sliceAfter(
		source,
		'for (const stream of this.streams.values()) {',
		280,
	);
	assert.match(
		body,
		/try\s*\{\s*stream\.destroy\(error\);\s*\}\s*catch[\s\S]*this\.streams\.clear\(\);/,
	);
});

test('demo syncRelay checks signal.aborted and removes abort listener after Promise.race', () => {
	const source = read('demo/syncRelay.js');
	const body = sliceAfter(
		source,
		'if (signal.aborted) throw signal.reason;',
		420,
	);
	assert.match(
		body,
		/finally\s*\{\s*if\s*\(onAbort\)\s*signal\.removeEventListener\('abort', onAbort\);\s*\}/,
	);
});
