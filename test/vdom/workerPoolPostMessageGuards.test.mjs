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

test('vdom/WorkerPool.ts isolates errors when flushing queuedMessages', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/WorkerPool.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'for (const item of pending) {', 240);
	assert.match(
		body,
		/try\s*\{\s*slot\.worker\.postMessage\(item\.message,\s*item\.transfer\);\s*\}\s*catch\s*\{/,
	);
});

test('vdom/WorkerPool.ts postMessage returns false if slot.worker.postMessage throws', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/WorkerPool.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'const slot = this.slots.get(record.slotId);\n\t\tif (!slot) return false;',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*slot\.worker\.postMessage\(message,\s*transfer\);\s*return true;\s*\}\s*catch\s*\{\s*return false;\s*\}/,
	);
});

test('vdom/WorkerPool.ts wraps all slot.worker.terminate calls in try/catch', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/WorkerPool.ts'),
		'utf8',
	);
	const matches = source.match(/slot\.worker\.terminate\(\);/g) ?? [];
	assert.equal(matches.length, 4);
	const guarded =
		source.match(
			/try\s*\{\s*slot\.worker\.terminate\(\);\s*\}\s*catch\s*\{/g,
		) ?? [];
	assert.equal(guarded.length, 4);
});
