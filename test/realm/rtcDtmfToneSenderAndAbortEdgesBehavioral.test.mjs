import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('ToneSender handles start, mid, rollover past 0xffff, 3x end, pause, and clear', () => {
	const { TONES, ToneSender, eventPayload } = loadTs('src/rtc/dtmf.ts');

	assert.equal(TONES, '0123456789*#ABCD');
	assert.deepEqual(
		eventPayload([
			{ name: 'opus', clock: 48000 },
			{ name: 'TELEPHONE-EVENT', clock: 48000 },
			{ name: 'telephone-event', clock: 8000 },
		]),
		{ name: 'telephone-event', clock: 8000 },
	);
	assert.equal(eventPayload([{ name: 'opus', clock: 48000 }]), null);

	const sender = new ToneSender();
	assert.equal(sender.frame(1000, 8000, 0), null);

	// 100 ms at 8000 Hz = 800 units.
	sender.add(5, 100);
	assert.deepEqual(sender.frame(1000, 8000, 10), []);

	const mid = sender.frame(1160, 8000, 30);
	assert.equal(mid.length, 1);
	assert.equal(mid[0].marker, true);
	assert.equal(mid[0].time, 1000);
	assert.deepEqual(Array.from(mid[0].payload), [5, 10, 0, 160]);

	const end = sender.frame(1800, 8000, 110);
	assert.equal(end.length, 3);
	for (const pkt of end) {
		assert.equal(pkt.marker, false);
		assert.equal(pkt.time, 1000);
		assert.deepEqual(Array.from(pkt.payload), [
			5,
			0x80 | 10,
			800 >> 8,
			800 & 0xff,
		]);
	}

	// Next tone waits until > 50 ms after endedAt (110).
	sender.add(1, 100);
	assert.equal(sender.frame(2000, 8000, 150), null);
	assert.deepEqual(sender.frame(2000, 8000, 161), []);
	sender.clear();
	assert.equal(sender.frame(2500, 8000, 200), null);

	// Rollover past MAX_UNITS (0xffff).
	sender.add(2, 10000);
	assert.deepEqual(sender.frame(0, 8000, 300), []);
	const first = sender.frame(160, 8000, 320);
	assert.equal(first.length, 1);
	assert.equal(first[0].marker, true);
	const split = sender.frame(0xffff + 10, 8000, 9000);
	assert.equal(split.length, 2);
	assert.equal(split[0].time, 0);
	assert.deepEqual(Array.from(split[0].payload), [2, 10, 0xff, 0xff]);
	assert.equal(split[1].time, 0xffff + 10);
	assert.deepEqual(Array.from(split[1].payload), [2, 10, 0, 10]);
});

test('peerAbort formats causes 12, 13, unknown, and UTF-8 hex payloads', () => {
	const { peerAbort } = loadTs('src/rtc/abort.ts');

	assert.deepEqual(peerAbort(12, '436c6f73652063616c6c6564'), {
		cause: 12,
		message: 'User-Initiated Abort, reason=Close called',
	});
	assert.deepEqual(peerAbort(13, '626164'), {
		cause: 12,
		message: 'Protocol Violation, additional_information=bad',
	});
	assert.deepEqual(peerAbort(99, '6f6b'), {
		cause: 12,
		message: '',
	});
	assert.deepEqual(peerAbort(12, ''), {
		cause: 12,
		message: 'User-Initiated Abort, reason=',
	});
});
