import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const cacheSource = fs.readFileSync('src/server/cache.ts', 'utf8');
const orbSource = fs.readFileSync('src/server/orb.ts', 'utf8');
const textDocSource = fs.readFileSync(
	'src/server/extensions/textDocument.ts',
	'utf8',
);

test('server cache stream controller wraps error and enqueue calls in try/catch', () => {
	assert.ok(
		cacheSource.includes('branch.enqueue(chunk.value);') &&
			cacheSource.includes('stores[i] = null;') &&
			cacheSource.includes('try {\n\t\t\t\tcontroller.enqueue(chunk.value);'),
		'expected guarded branch and response enqueue in cache.ts',
	);
});

test('server orb stream controller wraps async close, enqueue, and error in try/catch', () => {
	assert.ok(
		orbSource.includes('try {\n\t\t\t\t\t\tcontroller.enqueue(value);') &&
			orbSource.includes('try {\n\t\t\t\t\t\tcontroller.error(error);'),
		'expected guarded enqueue and error in orb.ts',
	);
});

test('server textDocument stream controller wraps async enqueue calls in try/catch', () => {
	assert.ok(
		textDocSource.includes(
			'try {\n\t\t\t\t\t\tcontroller.enqueue(encoder.encode(escapeText(text)));',
		) &&
			textDocSource.includes(
				'const rest = decoder.decode();\n\t\t\t\t\ttry {\n\t\t\t\t\t\tcontroller.enqueue(',
			),
		'expected guarded enqueue calls in textDocument.ts',
	);
});
