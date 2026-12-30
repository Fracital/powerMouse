import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 360) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('carrierHost isolates client.watch.close() when replacing watch port', () => {
	const source = read('src/transport/carrierHost.ts');
	const body = sliceAfter(source, 'if (watch instanceof MessagePort) {', 200);
	assert.match(
		body,
		/try\s*\{\s*client\.watch\?\.close\(\);\s*\}\s*catch[\s\S]*client\.watch = watch;/,
	);
});

test('Http3Transport blackhole() isolates live.close() before #lost()', () => {
	const source = read('src/transport/http3/Http3Transport.ts');
	const body = sliceAfter(
		source,
		'the connection is closed and its requests go',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*live\.close\(\);\s*\}\s*catch[\s\S]*this\.#lost\(origin, live\);/,
	);
});

test('h3Thread maybeClosePort() isolates port.close()', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(source, 'const maybeClosePort = () => {', 220);
	assert.match(body, /try\s*\{\s*port\.close\(\);\s*\}\s*catch/);
});
