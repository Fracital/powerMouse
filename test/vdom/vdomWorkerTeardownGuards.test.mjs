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

test('vdomWorker catches preload rejections and guards peer postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	const modScript = sliceAfter(
		source,
		'// preload or module script execution rejected',
		80,
	);
	assert.match(modScript, /preload or module script execution rejected/);

	const asyncScript = sliceAfter(
		source,
		'// preload rejected during teardown',
		80,
	);
	assert.match(asyncScript, /preload rejected during teardown/);

	const peer = sliceAfter(source, 'const payload: VdomPeerPayload = {', 420);
	assert.match(peer, /try\s*\{[\s\S]*entry\.port\.postMessage\(/);
	assert.match(peer, /catch\s*\{\s*return false;\s*\}/);
});
