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

test('direct readStreamToBytes releases reader lock in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/direct/index.ts'),
		'utf8',
	);
	const body = sliceAfter(source, 'async function readStreamToBytes(', 900);
	assert.match(body, /const reader = body\.getReader\(\);/);
	assert.match(body, /try\s*\{\s*for \(;;\)/);
	assert.match(body, /finally\s*\{[\s\S]*reader\.releaseLock\(\);/);
});

test('rtc audio and video #pump release reader locks in finally', () => {
	for (const relPath of ['src/rtc/audio.ts', 'src/rtc/video.ts']) {
		const source = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
		const body = sliceAfter(source, 'async #pump(reader:', 700);
		assert.match(
			body,
			/finally\s*\{[\s\S]*reader\.releaseLock\(\);/,
			`${relPath} #pump must release reader lock in finally`,
		);
	}
});
