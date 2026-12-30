import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('controller site.ts isolates bus.close() before buses.delete(id)', () => {
	const source = read('src/controller/site.ts');
	const marker = 'if (!open.has(id)) {';
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	const body = source.slice(idx, idx + 220);
	assert.match(
		body,
		/try\s*\{\s*bus\.close\(\);\s*\}\s*catch[\s\S]*buses\.delete\(id\);/,
	);
});
