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

test('wispSplit PortOutlet guards batch and end postMessage calls', () => {
	const source = read('src/transport/wispSplit.ts');
	const body = sliceAfter(source, 'class PortOutlet implements Outlet', 700);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(batch satisfies LaneMessage, batch\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/try\s*\{\s*this\.port\.postMessage\('end' satisfies LaneMessage\);\s*\}\s*catch[\s\S]*this\.port\.close\(\);/,
	);
});

test('wispSplit lane guards batch and end postMessage calls', () => {
	const source = read('src/transport/wispSplit.ts');
	const body = sliceAfter(
		source,
		'const batch = new PacketBatch((sent) => {',
		650,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(sent satisfies LaneMessage, sent\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\('end' satisfies LaneMessage\);\s*\}\s*catch[\s\S]*port\.close\(\);/,
	);
});

test('carrierClient watchPage and riderCarrier guard postMessage calls', () => {
	const source = read('src/transport/carrierClient.ts');
	const watch = sliceAfter(
		source,
		'function watchPage(port: MessagePort)',
		500,
	);
	assert.match(watch, /try\s*\{\s*port1\.postMessage\(LEFT\);\s*\}\s*catch/);

	const batch = sliceAfter(source, 'const batch = batches', 300);
	assert.match(
		batch,
		/try\s*\{\s*port\.postMessage\(packets, packets\);\s*\}\s*catch/,
	);

	const write = sliceAfter(source, 'if (batch) batch.push(own);', 200);
	assert.match(
		write,
		/try\s*\{\s*port\.postMessage\(own, \[own\]\);\s*\}\s*catch/,
	);
});

test('serviceWorker STANDBY_DECLINED guards postMessage before closing ports', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(
		source,
		'if (standby && controllers.has(directory))',
		420,
	);
	assert.match(
		body,
		/try\s*\{\s*ports\[0\]\?\.postMessage\(\{[\s\S]*STANDBY_DECLINED[\s\S]*\}\);\s*\}\s*catch[\s\S]*for \(const port of ports\) \{\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch/,
	);
});
