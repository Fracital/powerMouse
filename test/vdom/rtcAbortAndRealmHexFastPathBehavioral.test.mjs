import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/rtc/abort.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { peerAbort } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('peerAbort decodes User-Initiated Abort and Protocol Violation hex payloads accurately', () => {
	const closeHex = Buffer.from('Close called').toString('hex');
	assert.deepEqual(peerAbort(12, closeHex), {
		cause: 12,
		message: 'User-Initiated Abort, reason=Close called',
	});

	const protoHex = Buffer.from('bad frame').toString('hex').toUpperCase();
	assert.deepEqual(peerAbort(13, protoHex), {
		cause: 12,
		message: 'Protocol Violation, additional_information=bad frame',
	});

	assert.deepEqual(peerAbort(12, ''), {
		cause: 12,
		message: 'User-Initiated Abort, reason=',
	});

	assert.deepEqual(peerAbort(99, closeHex), {
		cause: 12,
		message: '',
	});
});

test('mdnIndexedDbAndWorkers getRandomValues hex loops decode lower and upper hex without parseInt', () => {
	const src = fs.readFileSync(
		path.resolve('src/realm/mdnIndexedDbAndWorkers.ts'),
		'utf8',
	);
	const marker = 'const hex = hostGetRandomHex(arr.byteLength);';
	const matches = [];
	let idx = src.indexOf(marker);
	while (idx !== -1) {
		const end = src.indexOf('return arr;', idx);
		assert.ok(end > idx, 'return arr not found');
		matches.push(src.slice(idx, end + 'return arr;'.length));
		idx = src.indexOf(marker, end);
	}
	assert.equal(matches.length, 2, 'expected 2 getRandomValues hex loops');

	const sample = new Uint8Array(64);
	for (let i = 0; i < sample.length; i++) sample[i] = (i * 41 + 9) & 255;
	const lower = Buffer.from(sample).toString('hex');
	const upper = lower.toUpperCase();

	for (const snippet of matches) {
		assert.ok(
			!snippet.includes('parseInt('),
			'fast path must not call parseInt',
		);
		const fn = new Function('arr', 'hostGetRandomHex', snippet);
		const outLower = new Uint8Array(sample.length);
		assert.equal(
			fn(outLower, () => lower),
			outLower,
		);
		assert.deepEqual(outLower, sample);

		const outUpper = new Uint8Array(sample.length);
		fn(outUpper, () => upper);
		assert.deepEqual(outUpper, sample);

		const outShort = new Uint8Array(4);
		fn(outShort, () => '0aFf');
		assert.deepEqual(outShort, new Uint8Array([0x0a, 0xff, 0x00, 0x00]));
	}
});
