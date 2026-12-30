import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 600) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('ResumableRuntime guards subresource fetch race against late rejections and timer leaks', () => {
	const source = read('src/vdom/ResumableRuntime.ts');
	const body = sliceAfter(
		source,
		'const fetchCall = fetcher(task, ctrl.signal);',
		750,
	);
	assert.match(body, /fetchCall\.then\(clearTimer, clearTimer\);/);
	assert.match(
		body,
		/\}\s*catch\s*\{\s*if \(timer !== null\)\s*\{\s*clearTimeout\(timer\);\s*timer = null;\s*\}/,
	);
});

test('WorkerDomBridge guards binaryFetch abort race against late rejections', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	const body = sliceAfter(
		source,
		'const fetchCall = binaryFetch(resolvedUrl, reqInit);',
		450,
	);
	assert.match(body, /fetchCall\.then\(cleanupAbort, cleanupAbort\);/);
});

test('vdomWorker guards CSS import preload race against late rejections', () => {
	const source = read('src/vdom/vdomWorker.ts');
	const body = sliceAfter(
		source,
		"const preloadCall = this.preloadResource(entry.url, 'stylesheet');",
		350,
	);
	assert.match(body, /preloadCall\.then\(clearTimer, clearTimer\);/);
});
