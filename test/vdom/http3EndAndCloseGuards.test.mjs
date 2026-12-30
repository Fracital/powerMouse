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

test('Http3Transport end() isolates conn.close() before #lost()', () => {
	const source = read('src/transport/http3/Http3Transport.ts');
	const body = sliceAfter(source, 'this.#channelEnded.add(conn);', 220);
	assert.match(
		body,
		/try\s*\{\s*conn\.close\(\);\s*\}\s*catch[\s\S]*this\.#lost\(origin, conn\);/,
	);
});

test('h3Thread close() isolates conn.close() before report(id)', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(source, 'close: async (id) => {', 200);
	assert.match(
		body,
		/try\s*\{\s*connections\.get\(id\)\?\.conn\.close\(\);\s*\}\s*catch[\s\S]*report\(id\);/,
	);
});
