import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('Cookies.ts guards client.postMessage and broadcast channel postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/Cookies.ts'),
		'utf8',
	);
	const notify = sliceAfter(source, 'for (const client of windows)', 320);
	assert.match(notify, /try\s*\{\s*client\.postMessage\(/);
	assert.match(notify, /catch\s*\{\s*\/\/ client navigated away/);

	const write = sliceAfter(source, 'this.#forget(domain);', 300);
	assert.match(write, /try\s*\{\s*this\.#channel\?\.postMessage\(/);
	assert.match(write, /catch\s*\{\s*\/\/ broadcast channel closed/);
});
