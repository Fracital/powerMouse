import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 300) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('ShardedTransport call() attaches catch to raced rpc call', () => {
	const source = read('src/transport/ShardedTransport.ts');
	const body = sliceAfter(
		source,
		'call<Method extends keyof ShardBound>(',
		360,
	);
	assert.match(
		body,
		/const rpcCall = this\.#rpc\.call\(method, args, transfer\);\s*rpcCall\.catch\(\(\) => \{\}\);\s*return Promise\.race\(\[rpcCall, this\.#failed\]\);/,
	);
});

test('h3Thread load() attaches catch to raced load call', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(
		source,
		"const loadCall = rpc.call('load', moduleUrl);",
		160,
	);
	assert.match(
		body,
		/loadCall\.catch\(ignore\);\s*await Promise\.race\(\[loadCall, failed\]\);/,
	);
});
