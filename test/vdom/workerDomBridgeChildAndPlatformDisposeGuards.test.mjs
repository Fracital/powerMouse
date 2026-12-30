import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('WorkerDomBridge isolates child iframe handle/realm dispose errors', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	assert.match(
		source,
		/try\s*\{\s*record\.childHandle\?\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*record\.childRealm\?\.dispose\(\);\s*\}\s*catch/,
	);
	assert.match(
		source,
		/if \(record\.childHandle\)\s*\{\s*try\s*\{\s*record\.childHandle\.dispose\(\);\s*\}\s*catch[\s\S]*if \(record\.childRealm\)\s*\{\s*try\s*\{\s*record\.childRealm\.dispose\(\);\s*\}\s*catch/,
	);
});

test('WorkerDomBridge dispose() isolates platformApis, graphicsMediaApis, and view transition errors', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	const marker = 'historyDispatchByObject.delete(historyObj);';
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	const body = source.slice(idx, idx + 460);
	assert.match(body, /try\s*\{\s*platformApis\.dispose\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*graphicsMediaApis\.dispose\(\);\s*\}\s*catch/);
	assert.match(
		body,
		/try\s*\{\s*activeViewTransition\?\.skipTransition\(\);\s*\}\s*catch/,
	);
});
