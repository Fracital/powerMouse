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

test('controller remote.dispose() isolates port.close() and tw.terminate()', () => {
	const source = read('src/controller/index.ts');
	const body = sliceAfter(source, 'remote.dispose = () => {', 300);
	assert.match(
		body,
		/try\s*\{\s*tw\.goodbye\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*tw\.terminate\(\);\s*\}\s*catch/,
	);
});

test('controller adblock port replacement and close isolate port.close()', () => {
	const source = read('src/controller/index.ts');
	const replaceBody = sliceAfter(
		source,
		'const prev = this.#adblockPorts.get(frame);',
		220,
	);
	assert.match(
		replaceBody,
		/try\s*\{\s*prev\?\.close\(\);\s*\}\s*catch[\s\S]*this\.#adblockPorts\.set\(frame, port\);/,
	);
	const closeBody = sliceAfter(source, "if (msg.type === 'close') {", 280);
	assert.match(
		closeBody,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*this\.#adblockPorts\.delete\(frame\);/,
	);
});
