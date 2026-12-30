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

test('controller guards worker module postMessage and rejection', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/controller/index.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'const modules = new MessageChannel();', 420);
	assert.match(body, /modules\.port1\.postMessage\(/);
	assert.match(body, /catch\s*\{\s*\/\/ worker port closed/);
	assert.match(body, /\/\/ module compilation failed/);
});

test('controller guards adblock port broadcasts and prunes dead ports', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/controller/index.ts'),
		'utf8',
	);
	const first = sliceAfter(
		source,
		'for (const [id, port] of this.#adblockPorts)',
		260,
	);
	assert.match(first, /try\s*\{\s*port\.postMessage\(/);
	assert.match(first, /this\.#adblockPorts\.delete\(id\)/);
});
