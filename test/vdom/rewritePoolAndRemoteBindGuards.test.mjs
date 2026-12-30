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

test('rewritePool #drop() isolates abort and close before settling waiters and draining queue', () => {
	const source = read('src/server/rewritePool.ts');
	const body = sliceAfter(source, '#drop(member: Member, reason: string)', 560);
	assert.match(
		body,
		/try\s*\{\s*member\.ac\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*member\.rpc\.abort\([\s\S]*?\);\s*\}\s*catch[\s\S]*try\s*\{\s*member\.port\.close\(\);\s*\}\s*catch[\s\S]*this\.#settleReadyWaiters\(false\);[\s\S]*this\.#drainQueue\(\);/,
	);
});

test('remoteExtensions and remoteBlocker bind() isolate #portAc.abort()', () => {
	for (const rel of [
		'src/server/remoteExtensions.ts',
		'src/server/remoteBlocker.ts',
	]) {
		const source = read(rel);
		const body = sliceAfter(source, 'bind(port: MessagePort)', 240);
		assert.match(
			body,
			/try\s*\{\s*this\.#portAc\?\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#port\?\.close\(\);\s*\}\s*catch/,
		);
	}
});
