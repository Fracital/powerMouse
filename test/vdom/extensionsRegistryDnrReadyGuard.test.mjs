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

test('extensions registry isolates DNR install failures and catches #ready rejections', () => {
	const source = read('src/server/extensions/registry.ts');
	const body = sliceAfter(
		source,
		'if (this.#ready)\n\t\t\tvoid this.#ready',
		320,
	);
	assert.match(
		body,
		/for \(const loaded of this\.enabled\(\)\)\s*\{\s*try\s*\{\s*await this\.#dnrInstall\(loaded, host\);\s*\}\s*catch/,
	);
	assert.match(body, /\.catch\(\(\) => \{\}\);/);
});
