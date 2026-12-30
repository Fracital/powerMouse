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

test('transport worker cleanup() and goodbye() isolate abort and cleanup errors', () => {
	const source = read('src/transport/worker.ts');
	const cleanupBody = sliceAfter(source, 'const cleanup = () => {', 480);
	assert.match(
		cleanupBody,
		/try\s*\{\s*asked\.abort\('Decorate port closed'\);\s*\}\s*catch[\s\S]*try\s*\{\s*decorate\.close\(\);\s*\}\s*catch/,
	);
	const goodbyeBody = sliceAfter(
		source,
		'for (const cleanup of decorateCleanups)',
		200,
	);
	assert.match(
		goodbyeBody,
		/try\s*\{\s*cleanup\(\);\s*\}\s*catch[\s\S]*goodbyeAll\(\);/,
	);
});

test('serviceWorker identityChooser isolates gone.port1.close() on reply close', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(source, 'const gone = new MessageChannel();', 260);
	assert.match(
		body,
		/reply\.addEventListener\('close',\s*\(\)\s*=>\s*\{\s*try\s*\{\s*gone\.port1\.close\(\);\s*\}\s*catch/,
	);
});
