import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 500) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('extensions registry cookies list() parses URL once and returns empty array on invalid URL', () => {
	const source = read('src/server/extensions/registry.ts');
	const body = sliceAfter(
		source,
		'const list = async (url?: string) => {',
		480,
	);
	assert.match(
		body,
		/let parsed: URL \| undefined;\s*if \(url\)\s*\{\s*try\s*\{\s*parsed = new URL\(url\);\s*\}\s*catch\s*\{\s*return \[\];\s*\}\s*\}/,
	);
	assert.match(body, /jar\.list\(parsed\?\.origin\)/);
	assert.match(body, /const \{ pathname, protocol \} = parsed;/);
});
