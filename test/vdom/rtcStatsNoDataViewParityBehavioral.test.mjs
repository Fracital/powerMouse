import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStats() {
	const built = await esbuild.build({
		entryPoints: ['src/rtc/stats.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

function makeStunBindingRequest(
	ufragPair = 'peer:local',
	priority = 0x6e0001ff,
) {
	const name = new TextEncoder().encode(ufragPair);
	const paddedNameLen = (name.length + 3) & ~3;
	const msgLen = 8 + 4 + paddedNameLen + 4 + 4;
	const buf = new Uint8Array(20 + msgLen);
	const dv = new DataView(buf.buffer);
	dv.setUint16(0, 0x0001); // Binding Request
	dv.setUint16(2, msgLen);
	dv.setUint32(4, 0x2112a442); // STUN magic cookie
	for (let i = 0; i < 12; i++) buf[8 + i] = i + 1;
	let at = 20;
	dv.setUint16(at, 0x0024); // PRIORITY
	dv.setUint16(at + 2, 4);
	dv.setUint32(at + 4, priority);
	at += 8;
	dv.setUint16(at, 0x0006); // USERNAME
	dv.setUint16(at + 2, name.length);
	buf.set(name, at + 4);
	at += 4 + paddedNameLen;
	dv.setUint16(at, 0x802a); // ICE-CONTROLLING
	dv.setUint16(at + 2, 8);
	at += 4;
	dv.setUint16(at, 0x0025); // USE-CANDIDATE
	dv.setUint16(at + 2, 0);
	return buf;
}

function makeRtpPacket(ssrc = 0xdeadbeef, seq = 0x1234, pt = 111) {
	const buf = new Uint8Array(12 + 4 + 4 + 32);
	buf[0] = 0x90; // V=2, X=1
	buf[1] = pt;
	buf[2] = (seq >>> 8) & 0xff;
	buf[3] = seq & 0xff;
	buf[8] = (ssrc >>> 24) & 0xff;
	buf[9] = (ssrc >>> 16) & 0xff;
	buf[10] = (ssrc >>> 8) & 0xff;
	buf[11] = ssrc & 0xff;
	// 1-word RTP header extension
	buf[12] = 0xbe;
	buf[13] = 0xde;
	buf[14] = 0x00;
	buf[15] = 0x01;
	return buf;
}

test('TransportStats parses STUN attributes and RTP headers accurately without DataView', async () => {
	const { TransportStats } = await loadStats();
	const stats = new TransportStats();

	stats.payloads(new Map([[111, { clock: 48000, sound: true }]]));
	stats.local(
		'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host',
		'192.0.2.1:5000',
	);

	// Wrap STUN request with non-zero byteOffset to verify subarray safety.
	const stunRaw = makeStunBindingRequest('abcd:efgh', 0x6e0001ff);
	const padded = new Uint8Array(stunRaw.length + 5);
	padded.set(stunRaw, 3);
	const stunSlice = padded.subarray(3, 3 + stunRaw.length);

	stats.received('192.0.2.1:5000', '198.51.100.2:6000', stunSlice);
	assert.equal(stats.report().iceRole, 'unknown');

	const rtp = makeRtpPacket(0x89abcdef, 0x0042, 111);
	stats.sent('192.0.2.1:5000', '198.51.100.2:6000', rtp);
	stats.received('192.0.2.1:5000', '198.51.100.2:6000', rtp);

	const { sent, received } = stats.rtp();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].ssrc, 0x89abcdef);
	assert.equal(sent[0].packets, 1);
	assert.equal(received.length, 1);
	assert.equal(received[0].ssrc, 0x89abcdef);
	assert.equal(received[0].packets, 1);
	assert.equal(typeof received[0].jitter, 'number');

	const remotes = stats.report().remotes;
	assert.equal(remotes.length, 1);
	assert.equal(remotes[0].priority, 0x6e0001ff);
	assert.equal(remotes[0].usernameFragment, 'efgh');
});
