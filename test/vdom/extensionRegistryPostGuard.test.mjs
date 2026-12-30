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

test('extensions/registry.ts #post guards BroadcastChannel and closes in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/extensions/registry.ts'),
		'utf8',
	);
	const body = sliceAfter(source, '#post(id: string, message: unknown)', 350);
	assert.match(body, /try\s*\{[\s\S]*new BroadcastChannel\(/);
	assert.match(body, /finally\s*\{\s*bus\.close\(\);\s*\}/);
	assert.match(body, /catch\s*\{[\s\S]*no BroadcastChannel/);
});

test('extensions/registry.ts #broadcast guards BroadcastChannel and closes in finally', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/extensions/registry.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'#broadcast(id: string, message: unknown)',
		500,
	);
	assert.match(body, /let bus: BroadcastChannel \| undefined;/);
	assert.match(body, /try\s*\{[\s\S]*new BroadcastChannel\(/);
	assert.match(body, /finally\s*\{[\s\S]*bus\?\.close\(\);[\s\S]*\}/);
});
