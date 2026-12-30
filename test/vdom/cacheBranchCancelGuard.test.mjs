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

test('server/cache.ts branch cancel isolates store errors and catches reader.cancel', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/cache.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'async cancel(reason) {', 450);
	assert.match(
		body,
		/try\s*\{\s*stores\[i\]\?\.error\(abortError\);\s*\}\s*catch\s*\{/,
	);
	assert.match(body, /await reader\.cancel\(reason\)\.catch\(ignore\);/);
	assert.match(body, /finally\s*\{\s*try\s*\{\s*reader\.releaseLock\(\);/);
});

test('server/cache.ts branch chunk.done isolates store close errors', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/cache.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'if (chunk.done) {', 240);
	assert.match(body, /try\s*\{\s*stores\[i\]\?\.close\(\);\s*\}\s*catch\s*\{/);
});
