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

test('Fetch readStreamBytes releases reader lock in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/inject/modules/Fetch.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const reader = stream.getReader();', 1100);
	assert.match(body, /try\s*\{\s*for \(;;\)/);
	assert.match(body, /finally\s*\{[\s\S]*reader\.releaseLock\(\);/);
});

test('edgeBundleWire inflateStream releases reader lock in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/edgeBundleWire.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'const reader = ds.readable.getReader();',
		700,
	);
	assert.match(body, /catch\s*\(err\)\s*\{[\s\S]*reader\.cancel\(\)/);
	assert.match(body, /finally\s*\{[\s\S]*reader\.releaseLock\(\);/);
});
