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

test('serviceWorkers #send guards client.postMessage against closed clients', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorkers.ts'),
		'utf8',
	);
	const body = sliceAfter(source, '#send(client: Client,', 240);
	assert.match(body, /try\s*\{\s*client\.postMessage\(/);
	assert.match(body, /catch\s*\{\s*\/\/ client navigated away/);
});

test('serviceWorkers preload drop handles rejected state.response', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorkers.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'state.response.then(', 140);
	assert.match(body, /,\s*\(\)\s*=>\s*\{\s*\},?\s*\);/);
});
