import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 420) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('WorkerDomBridge dispose() isolates child iframe and popup dispose errors', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	const body = sliceAfter(
		source,
		'for (const rec of childIFrames.values()) {',
		420,
	);
	assert.match(
		body,
		/try\s*\{\s*rec\.dispose\(\);\s*\}\s*catch[\s\S]*childIFrames\.clear\(\);[\s\S]*for \(const popup of openedPopups\)\s*\{\s*try\s*\{\s*popup\.dispose\(\);\s*\}\s*catch[\s\S]*openedPopups\.clear\(\);/,
	);
});

test('WorkerDomBridge dispose() isolates observer, channel, XHR abort, and rAF hook errors', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	const body = sliceAfter(
		source,
		'for (const rec of childIFrames.values()) {',
		2800,
	);
	assert.match(
		body,
		/for \(const obs of Array\.from\(activeResizeObservers\)\)\s*\{\s*try\s*\{\s*obs\.disconnect\(\);\s*\}\s*catch[\s\S]*activeResizeObservers\.clear\(\);/,
	);
	assert.match(
		body,
		/for \(const ch of openBroadcastChannels\)\s*\{\s*try\s*\{\s*ch\.close\(\);\s*\}\s*catch[\s\S]*openBroadcastChannels\.clear\(\);/,
	);
	assert.match(
		body,
		/for \(const ctrl of activeXhrControllers\)\s*\{\s*try\s*\{\s*ctrl\.abort\(\);\s*\}\s*catch[\s\S]*activeXhrControllers\.clear\(\);/,
	);
	assert.match(
		body,
		/for \(const hook of rafTeardownHooks\)\s*\{\s*try\s*\{\s*hook\(\);\s*\}\s*catch[\s\S]*rafTeardownHooks\.length = 0;/,
	);
});
