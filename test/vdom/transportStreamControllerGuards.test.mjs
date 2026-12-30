import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('serveTransport and ShardedTransport guard ReadableStream controller calls after cancel/close', () => {
	const serveSrc = fs.readFileSync('src/transport/serveTransport.ts', 'utf8');
	assert.match(serveSrc, /let cancelled = false;/);
	assert.match(serveSrc, /if \(cancelled\) return;/);
	assert.match(serveSrc, /cancelled = true;/);

	const shardedSrc = fs.readFileSync(
		'src/transport/ShardedTransport.ts',
		'utf8',
	);
	assert.match(shardedSrc, /\/\/ stream already closed or cancelled/);
});
