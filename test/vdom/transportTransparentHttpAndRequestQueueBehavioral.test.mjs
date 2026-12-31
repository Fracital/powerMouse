import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

test('requestQueue formats credentialed, anonymous, and image queue values', async () => {
	const mod = await bundleAndImport('src/transport/requestQueue.ts');
	assert.equal(mod.REQUEST_QUEUE, '$stomp$queue');
	assert.equal(mod.SEEN_URGENCY, 1);
	assert.equal(mod.FIRST_IMAGES_URGENCY, 2);
	assert.equal(
		mod.queueValue(2, true, 'req-1', 12345, false),
		'2 credentialed req-1 12345',
	);
	assert.equal(
		mod.queueValue(1, false, 'req-2', 67890, true),
		'1 anonymous req-2 67890 image',
	);
});

test('compileDomainMatcher and AdSessionTracker match hosts accurately', async () => {
	const mod = await bundleAndImport('src/transport/transparentHttp.ts');

	const empty = mod.compileDomainMatcher([]);
	assert.equal(empty('example.com'), false);

	const wild = mod.compileDomainMatcher(['*']);
	assert.equal(wild('anything.test'), true);
	assert.equal(wild('  '), false);

	const m = mod.compileDomainMatcher([
		'Ads.Example.COM.',
		'*.rev.iq',
		'.track.net',
	]);
	assert.equal(m('ads.example.com'), true);
	assert.equal(m('sub.rev.iq'), true);
	assert.equal(m('a.b.rev.iq.'), true);
	assert.equal(m('rev.iq'), false);
	assert.equal(m('notrev.iq'), false);
	assert.equal(m('pixel.track.net'), true);
	assert.equal(m('track.net'), false);

	const tracker = new mod.AdSessionTracker('https://ad.click.co.uk/offer');
	assert.equal(tracker.active, true);
	assert.equal(tracker.matchesUrl('https://sub.click.co.uk/next'), true);
	assert.equal(tracker.matchesUrl('https://other.co.uk/'), false);

	tracker.recordRedirect('https://tracker.mid.test/hop');
	assert.equal(tracker.matchesUrl('https://www.mid.test/land'), true);
	assert.equal(tracker.checkUserNavigation('https://shop.mid.test/cart'), true);
	assert.equal(tracker.active, true);

	assert.equal(tracker.checkUserNavigation('https://unrelated.org/'), false);
	assert.equal(tracker.active, false);
	assert.equal(tracker.recordPageNavigation('https://click.co.uk/'), false);
});

test('TLV encoding/decoding, encodeReqHead, parseRespHead, and parseErrorFrame', async () => {
	const mod = await bundleAndImport('src/transport/transparentHttp.ts');

	// Split and coalesced TLV frames.
	const f1 = mod.encodeTlvFrame(0x11, new Uint8Array([1, 2, 3]));
	const f2 = mod.encodeTlvFrame(0x13, new Uint8Array());
	const combined = new Uint8Array(f1.byteLength + f2.byteLength);
	combined.set(f1, 0);
	combined.set(f2, f1.byteLength);

	const dec = new mod.TlvDecoder();
	assert.deepEqual(dec.push(new Uint8Array(0)), []);
	assert.deepEqual(dec.push(combined.subarray(0, 3)), []);
	const frames = dec.push(combined.subarray(3));
	assert.equal(frames.length, 2);
	assert.equal(frames[0].type, 0x11);
	assert.deepEqual(Array.from(frames[0].payload), [1, 2, 3]);
	assert.equal(frames[1].type, 0x13);
	assert.equal(frames[1].payload.byteLength, 0);

	// encodeReqHead guards method/path length and strips forbidden header chars.
	assert.throws(() => mod.encodeReqHead('', '/', [], 0), RangeError);
	assert.throws(
		() => mod.encodeReqHead('A'.repeat(256), '/', [], 0),
		RangeError,
	);
	assert.throws(
		() => mod.encodeReqHead('GET', '/' + 'a'.repeat(0x10000), [], 0),
		RangeError,
	);
	const reqFrame = mod.encodeReqHead(
		'GET',
		'/ok',
		[
			['x-good', '1'],
			['x-bad\r\n', '2'],
			['x-nul', 'a\0b'],
		],
		3,
	);
	assert.equal(reqFrame[0], 0x01);
	assert.ok(new TextDecoder().decode(reqFrame).includes('x-good'));
	assert.ok(!new TextDecoder().decode(reqFrame).includes('x-bad'));
	assert.ok(!new TextDecoder().decode(reqFrame).includes('x-nul'));

	// parseRespHead round-trips valid frame and rejects truncated payloads.
	const enc = new TextEncoder();
	const proto = enc.encode('h2');
	const hn = enc.encode('content-type');
	const hv = enc.encode('text/plain');
	const respBuf = new Uint8Array(
		1 + 2 + 1 + proto.length + 2 + 2 + hn.length + 2 + hv.length,
	);
	const dv = new DataView(respBuf.buffer);
	let off = 0;
	respBuf[off++] = 1;
	dv.setUint16(off, 200, true);
	off += 2;
	respBuf[off++] = proto.length;
	respBuf.set(proto, off);
	off += proto.length;
	dv.setUint16(off, 1, true);
	off += 2;
	dv.setUint16(off, hn.length, true);
	off += 2;
	respBuf.set(hn, off);
	off += hn.length;
	dv.setUint16(off, hv.length, true);
	off += 2;
	respBuf.set(hv, off);
	assert.deepEqual(mod.parseRespHead(respBuf), {
		flags: 1,
		status: 200,
		proto: 'h2',
		headers: [['content-type', 'text/plain']],
	});
	assert.throws(() => mod.parseRespHead(new Uint8Array(3)));
	assert.throws(() =>
		mod.parseRespHead(respBuf.subarray(0, respBuf.length - 1)),
	);

	// parseErrorFrame decodes code+message and defaults to 502 on short payload.
	const msg = enc.encode('blocked host');
	const errBuf = new Uint8Array(2 + msg.length);
	new DataView(errBuf.buffer).setUint16(0, 403, true);
	errBuf.set(msg, 2);
	assert.deepEqual(mod.parseErrorFrame(errBuf), {
		status: 403,
		message: 'blocked host',
	});
	assert.deepEqual(mod.parseErrorFrame(new Uint8Array([1])), {
		status: 502,
		message: 'protocol error',
	});
});
