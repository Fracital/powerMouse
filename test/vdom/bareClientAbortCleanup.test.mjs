import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('bareClient WebSocketStream removes abort listener when socket closes or errors', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/bareClient.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			"const onAbort = () => socket.close(); const cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort);",
		),
		'bareClient WebSocketStream must keep an abort listener cleanup helper',
	);
	assert.ok(
		src.includes(
			"socket.addEventListener('close', (event) => { cleanupAbort(); resolveClosed(",
		),
		'bareClient WebSocketStream must remove abort listener on close',
	);
	assert.ok(
		src.includes('state.closed.catch(cleanupAbort);'),
		'bareClient WebSocketStream must remove abort listener when closed rejects',
	);
});
