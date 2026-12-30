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

test('ShardedTransport guards socket send/close port.postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/ShardedTransport.ts'),
		'utf8',
	);
	const body = sliceAfter(source, "type: 'data', data", 550);
	assert.match(body, /return Promise\.reject\(error\);/);
	assert.match(body, /try\s*\{\s*port\.postMessage\(\{\s*type: 'close'/);
});

test('rtc connection #post guards port.postMessage against closed port', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/rtc/connection.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'#post(message: WorkerMessage, transfer: Transferable[] = []) {',
		200,
	);
	assert.match(body, /try\s*\{\s*this\.#port\.postMessage\(/);
	assert.match(body, /catch\s*\{\s*\/\/ page port closed/);
});
