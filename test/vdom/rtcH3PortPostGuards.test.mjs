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

test('rtc/connection.ts guards transform port and bridge BroadcastChannel postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/rtc/connection.ts'),
		'utf8',
	);
	const transformBody = sliceAfter(
		source,
		"if (!audio) message.type = key ? 'key' : 'delta';",
		180,
	);
	assert.match(
		transformBody,
		/try\s*\{\s*port\.postMessage\(message,\s*\[data\]\);\s*\}\s*catch\s*\{/,
	);
	const bridgeBody = sliceAfter(
		source,
		'const bridge = this.#openBridge();',
		340,
	);
	assert.match(
		bridgeBody,
		/try\s*\{\s*bridge\.postMessage\([\s\S]*?\}\s*catch\s*\{/,
	);
});

test('rtc/worker.ts guards error port.postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/rtc/worker.ts'),
		'utf8',
	);
	const body = sliceAfter(source, "ev: 'error',", 200);
	assert.match(body, /satisfies WorkerEvent\);\s*\}\s*catch\s*\{/);
});

test('transport/http3/h3Thread.ts guards datagram post helper', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/transport/http3/h3Thread.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'const post = (buffer: ArrayBuffer) => {',
		160,
	);
	assert.match(
		body,
		/try\s*\{\s*port\.postMessage\(buffer,\s*\[buffer\]\);\s*\}\s*catch\s*\{/,
	);
});
