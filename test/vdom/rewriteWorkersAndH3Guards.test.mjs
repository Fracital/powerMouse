import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 500) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('rewriteWorkers guards all worker.terminate calls', () => {
	const source = read('src/controller/rewriteWorkers.ts');
	const pre = sliceAfter(
		source,
		'for (let i = size; i < prestarted.length; i++)',
		200,
	);
	assert.match(pre, /try\s*\{\s*prestarted\[i\]\.terminate\(\);\s*\}\s*catch/);

	const drop = sliceAfter(source, '#dropWorker(worker: Worker)', 250);
	assert.match(drop, /try\s*\{\s*worker\.terminate\(\);\s*\}\s*catch/);

	const term = sliceAfter(source, 'terminate() {', 350);
	assert.match(term, /try\s*\{\s*worker\.terminate\(\);\s*\}\s*catch/);
});

test('h3Thread guards worker.terminate on load failure', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(
		source,
		"await Promise.race([rpc.call('load', moduleUrl), failed]);",
		250,
	);
	assert.match(
		body,
		/try\s*\{\s*worker\.terminate\(\);\s*\}\s*catch[\s\S]*throw error;/,
	);
});
