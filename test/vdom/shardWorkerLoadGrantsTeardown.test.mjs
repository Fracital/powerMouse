import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 350) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('shardWorker cut() isolates lane teardown errors and clears lanes', () => {
	const source = read('src/transport/shardWorker.ts');
	const body = sliceAfter(source, 'cut: async (instance) => {', 260);
	assert.match(
		body,
		/for \(const end of entry\.lanes\)\s*\{\s*try\s*\{\s*end\(\);\s*\}\s*catch[\s\S]*entry\.lanes\.clear\(\);/,
	);
});

test('loadGrants sweepChannels() isolates port.close errors and deletes entry', () => {
	const source = read('src/server/loadGrants.ts');
	const body = sliceAfter(
		source,
		'for (const [client, port] of channels)',
		280,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*channels\.delete\(client\);/,
	);
});
