import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 600) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('Http3Transport clears wait and DNS race timers in finally', () => {
	const source = read('src/transport/http3/Http3Transport.ts');
	const connBody = sliceAfter(source, 'let waitTimer:', 360);
	assert.match(connBody, /clearTimeout\(waitTimer\)/);
	const dnsBody = sliceAfter(source, 'let dnsTimer:', 360);
	assert.match(dnsBody, /clearTimeout\(dnsTimer\)/);
});

test('serviceWorkers #kill() isolates rpc.abort() and host.stop() errors', () => {
	const source = read('src/server/serviceWorkers.ts');
	const body = sliceAfter(source, '#kill(instance: Instance) {', 960);
	assert.match(
		body,
		/try\s*\{\s*instance\.rpc\.abort\('The worker stopped'\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/try\s*\{\s*instance\.host\.stop\(instance\.id\);\s*\}\s*catch[\s\S]*this\.#instances\.delete\(instance\.version\);/,
	);
});
