import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('rtc dtmf eventPayload picks lowest clock telephone-event and ToneSender emits RFC 4733 packets', async () => {
	const { TONES, eventPayload, ToneSender } =
		await loadModule('src/rtc/dtmf.ts');

	assert.equal(TONES, '0123456789*#ABCD');
	assert.equal(eventPayload([{ name: 'opus', clock: 48000 }]), null);
	assert.deepEqual(
		eventPayload([
			{ name: 'opus', clock: 48000, pt: 111 },
			{ name: 'telephone-event', clock: 48000, pt: 126 },
			{ name: 'TELEPHONE-EVENT', clock: 8000, pt: 101 },
		]),
		{ name: 'TELEPHONE-EVENT', clock: 8000, pt: 101 },
	);

	const sender = new ToneSender();
	assert.equal(sender.frame(0, 8000, 0), null);

	sender.add(5, 40); // 40ms at 8000 Hz = 320 units
	// At start (duration 0), event begins and emits no packet yet.
	assert.deepEqual(sender.frame(1000, 8000, 100), []);

	// First packet sets marker=true, end bit=0, volume=10, duration=160.
	const first = sender.frame(1160, 8000, 120);
	assert.equal(first.length, 1);
	assert.equal(first[0].time, 1000);
	assert.equal(first[0].marker, true);
	assert.deepEqual(Array.from(first[0].payload), [5, 10, 0, 160]);

	// Middle packet sets marker=false, duration=240.
	const mid = sender.frame(1240, 8000, 130);
	assert.equal(mid.length, 1);
	assert.equal(mid[0].marker, false);
	assert.deepEqual(Array.from(mid[0].payload), [5, 10, 0, 240]);

	// Final packet emits 3 repeats with end bit (0x80 | 10 = 138), duration=320.
	const end = sender.frame(1320, 8000, 140);
	assert.equal(end.length, 3);
	for (const pkt of end) {
		assert.equal(pkt.time, 1000);
		assert.equal(pkt.marker, false);
		assert.deepEqual(Array.from(pkt.payload), [5, 0x80 | 10, 1, 64]);
	}

	// Next tone respects the 50ms inter-tone pause after endedAt=140.
	sender.add(1, 20);
	assert.equal(sender.frame(1480, 8000, 189), null);
	assert.deepEqual(sender.frame(1560, 8000, 191), []);

	// Long event exceeding MAX_UNITS (0xffff) splits into two segment reports.
	sender.clear();
	sender.add(9, 10_000); // 80,000 units at 8 kHz
	assert.deepEqual(sender.frame(0, 8000, 1000), []);
	const seg = sender.frame(65_540, 8000, 9000);
	assert.equal(seg.length, 2);
	assert.equal(seg[0].time, 0);
	assert.deepEqual(Array.from(seg[0].payload), [9, 10, 0xff, 0xff]);
	assert.equal(seg[1].time, 65_540);
	assert.deepEqual(Array.from(seg[1].payload), [9, 10, 0, 5]);

	sender.clear();
	assert.equal(sender.frame(70_000, 8000, 9500), null);
});

test('rtc abort peerAbort formats cause 12, cause 13, and unknown causes', async () => {
	const { peerAbort } = await loadModule('src/rtc/abort.ts');
	const toHex = (s) => Buffer.from(s, 'utf8').toString('hex');

	assert.deepEqual(peerAbort(12, toHex('Close called')), {
		cause: 12,
		message: 'User-Initiated Abort, reason=Close called',
	});
	assert.deepEqual(peerAbort(13, toHex('bad chunk')), {
		cause: 12,
		message: 'Protocol Violation, additional_information=bad chunk',
	});
	assert.deepEqual(peerAbort(99, toHex('ignored')), {
		cause: 12,
		message: '',
	});
});
