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

test('controller/site.ts guards BusRelay port.postMessage against closed port', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/controller/site.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'bus.onmessage = (event) => {', 220);
	assert.match(body, /try\s*\{\s*port\.postMessage\(/);
	assert.match(body, /catch\s*\{\s*\/\/ relay port closed/);
});
