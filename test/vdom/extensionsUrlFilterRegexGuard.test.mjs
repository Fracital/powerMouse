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

test('extensions UrlFilter guards urlMatches and originAndPathMatches against invalid RegExp', () => {
	const source = read('src/controller/extensions.ts');
	const helper = sliceAfter(source, 'function matchesFilterRegex(', 180);
	assert.match(
		helper,
		/try\s*\{\s*return new RegExp\(pattern\)\.test\(target\);\s*\}\s*catch\s*\{\s*return false;\s*\}/,
	);

	const checks = sliceAfter(source, "['urlMatches',", 220);
	assert.match(
		checks,
		/\['urlMatches', \(value\) => matchesFilterRegex\(value, noRef\)\]/,
	);
	assert.match(
		checks,
		/\[\s*'originAndPathMatches',\s*\(value\) => matchesFilterRegex\(value, url\.origin \+ path\)/,
	);
});
