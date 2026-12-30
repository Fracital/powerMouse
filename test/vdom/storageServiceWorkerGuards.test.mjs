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

test('server/Storage.ts broadcast isolates per-client postMessage errors', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/Storage.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'async function broadcast(', 420);
	assert.match(
		body,
		/try\s*\{\s*client\.postMessage\(\{\s*\[STORAGE_EVENT\]:\s*change\s*\}\);\s*\}\s*catch\s*\(error\)\s*\{/,
	);
});

test('server/serviceWorker.ts closes extensionRegistry BroadcastChannel in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'extensionRegistry.onChange((change) => {',
		360,
	);
	assert.match(body, /let bus: BroadcastChannel \| undefined;/);
	assert.match(body, /finally\s*\{\s*bus\?\.close\(\);\s*\}/);
});

test('server/serviceWorker.ts guards TRANSPORT_GONE postMessage and closes port in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'no controller registered for', 480);
	assert.match(
		body,
		/try\s*\{\s*port\?\.postMessage\(\{\s*\[TRANSPORT_GONE\]:\s*true\s*\}\);\s*\}\s*catch\s*\{[\s\S]*\}\s*finally\s*\{[\s\S]*port\?\.close\(\);/,
	);
});
