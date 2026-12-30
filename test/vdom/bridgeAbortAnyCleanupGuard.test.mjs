import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('WorkerDomBridge AbortSignal.any() cleanup isolates removeEventListener errors', () => {
	const source = read('src/vdom/WorkerDomBridge.ts');
	const marker = 'for (const item of listeners) {';
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	const body = source.slice(idx, idx + 280);
	assert.match(
		body,
		/try\s*\{\s*item\.sig\.removeEventListener\('abort', item\.fn\);\s*\}\s*catch[\s\S]*listeners\.length = 0;/,
	);
});
