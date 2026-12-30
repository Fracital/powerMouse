import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 450) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('Http3Transport closeAll() isolates conn.close errors', () => {
	const source = read('src/transport/http3/Http3Transport.ts');
	const body = sliceAfter(source, 'closeAll(): void {', 260);
	assert.match(
		body,
		/for \(const conn of this\.#connections\.values\(\)\)\s*\{\s*try\s*\{\s*conn\.close\(\);\s*\}\s*catch[\s\S]*this\.#connections\.clear\(\);/,
	);
});

test('wispSplit #end() isolates lane and waiting outlet end errors', () => {
	const source = read('src/transport/wispSplit.ts');
	const body = sliceAfter(source, '#end() {', 420);
	assert.match(
		body,
		/for \(const lane of this\.#lanes\)\s*\{\s*try\s*\{\s*lane\.end\(\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/for \(let i = 0; i < this\.#waiting\.length; i\+\+\)\s*\{\s*try\s*\{\s*this\.#waiting\[i\]\.end\(\);\s*\}\s*catch/,
	);
});

test('serviceWorker STANDBY_DECLINED isolates port.close loop', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(source, '[STANDBY_DECLINED]:', 320);
	assert.match(
		body,
		/for \(const port of ports\)\s*\{\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch/,
	);
});
