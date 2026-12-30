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

test('worker/Client.ts calls holdModules(null) if workerModules rejects', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/inject/worker/Client.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'this.expectModules();', 200);
	assert.match(body, /workerModules\.then\(/);
	assert.match(body, /this\.holdModules\(modules\)/);
	assert.match(body, /this\.holdModules\(null\)/);
});
