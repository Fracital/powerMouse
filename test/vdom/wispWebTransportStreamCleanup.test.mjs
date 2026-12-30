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

test('wispWebTransport closes late bidirectional lane streams when session already ended', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/wispWebTransport.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'session.createBidirectionalStream().then(',
		300,
	);
	assert.match(body, /if\s*\(ended\)\s*\{[\s\S]*stream\.writable\.close\(\)/);
	assert.match(body, /if\s*\(ended\)\s*\{[\s\S]*stream\.readable\.cancel\(\)/);
});

test('wispWebTransport releases datagram reader lock in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/wispWebTransport.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'const reader = session.datagrams.readable.getReader();',
		650,
	);
	assert.match(body, /finally\s*\{[\s\S]*reader\.releaseLock\(\);/);
});
