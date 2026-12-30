import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('ViewportHost media, SourceBuffer, and MediaSource listener cleanups are isolated', () => {
	const source = read('src/vdom/ViewportHost.ts');
	assert.match(
		source,
		/for \(const item of bound\)\s*\{\s*try\s*\{\s*mediaEl\.removeEventListener\(item\.type, item\.fn\);\s*\}\s*catch/,
	);
	assert.match(
		source,
		/entry\.cleanup\.push\(\(\) => \{\s*try\s*\{\s*sb\.removeEventListener\(evType, fn\);\s*\}\s*catch/,
	);
	assert.match(
		source,
		/cleanups\.push\(\(\) => \{\s*try\s*\{\s*ms\.removeEventListener\(evType, fn\);\s*\}\s*catch/,
	);
});
