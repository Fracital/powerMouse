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

test('vdomWorker catches preload hint and ordered dynamic script rejections', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	const hint = sliceAfter(
		source,
		'// preload hint rejected during teardown',
		80,
	);
	assert.match(hint, /preload hint rejected during teardown/);

	const ordered = sliceAfter(source, 'const drainOrdered = () => {', 700);
	assert.match(
		ordered,
		/entry\.settled = true;\s*entry\.result = null;\s*drainOrdered\(\);/,
	);
	assert.match(ordered, /dynamic script fetch rejected/);
});
