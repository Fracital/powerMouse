import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 500) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('RemoteTransport isolates socket and transport teardown loops', () => {
	const source = read('src/transport/RemoteTransport.ts');
	const hide = sliceAfter(source, 'if (!event.isTrusted) return;', 460);
	assert.match(
		hide,
		/for \(const close of openSockets\)\s*\{\s*try\s*\{\s*close\(\);\s*\}\s*catch/,
	);
	assert.match(
		hide,
		/for \(const close of \[\.\.\.openTransports\]\)\s*\{\s*try\s*\{\s*close\(\);\s*\}\s*catch/,
	);

	const gone = sliceAfter(source, 'private gone(port: MessagePort)', 360);
	assert.match(
		gone,
		/for \(const end of \[\.\.\.this\.sockets\]\)\s*\{\s*try\s*\{\s*end\(\);\s*\}\s*catch/,
	);
});

test('serveTransport goodbye() isolates socket teardown and port close', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(source, 'const goodbye = () => {', 360);
	assert.match(
		body,
		/for \(const end of \[\.\.\.sockets\]\)\s*\{\s*try\s*\{\s*end\(\);\s*\}\s*catch/,
	);
	assert.match(body, /try\s*\{\s*port\.close\(\);\s*\}\s*catch/);
});

test('rewrites stopNavigation() isolates per-stop callback errors', () => {
	const source = read('src/server/rewrites.ts');
	const body = sliceAfter(
		source,
		'const stops = navigationStops.get(url);',
		240,
	);
	assert.match(
		body,
		/for \(const stop of \[\.\.\.stops\]\)\s*\{\s*try\s*\{\s*stop\(\);\s*\}\s*catch/,
	);
});
