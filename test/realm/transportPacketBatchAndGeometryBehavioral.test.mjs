import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					MESSAGE_MAX,
					PacketBatch,
					ownBuffer,
					wispFeed,
				} from './src/transport/packetBatch.ts';
				export {
					shareGeometry,
					sharedGeometry,
				} from './src/controller/geometry.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makePacket(type, streamId, bodyLen = 0) {
	const buf = new ArrayBuffer(5 + bodyLen);
	const view = new Uint8Array(buf);
	view[0] = type;
	view[1] = streamId & 0xff;
	view[2] = (streamId >>> 8) & 0xff;
	view[3] = (streamId >>> 16) & 0xff;
	view[4] = (streamId >>> 24) & 0xff;
	return buf;
}

test('PacketBatch: flushes on max threshold, flush(), timer, and drops on clear()', async () => {
	const { PacketBatch } = await loadModules();
	const posted = [];
	const batch = new PacketBatch((items) => posted.push(items), { max: 10 });

	const p1 = new ArrayBuffer(6);
	const p2 = new ArrayBuffer(4);
	batch.push(p1);
	assert.equal(posted.length, 0);
	batch.push(p2);
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0], [p1, p2]);

	// clear drops pending packets without posting
	batch.push(new ArrayBuffer(3));
	batch.clear();
	batch.flush();
	assert.equal(posted.length, 1);

	// timer flush posts single small packet on next task
	const p3 = new ArrayBuffer(2);
	batch.push(p3);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(posted.length, 2);
	assert.deepEqual(posted[1], [p3]);
});

test('ownBuffer: returns backing buffer when full view, copies subview', async () => {
	const { ownBuffer } = await loadModules();
	const full = new Uint8Array([10, 20, 30, 40]);
	assert.equal(ownBuffer(full), full.buffer);

	const sub = full.subarray(1, 3);
	const owned = ownBuffer(sub);
	assert.notEqual(owned, full.buffer);
	assert.deepEqual([...new Uint8Array(owned)], [20, 30]);
});

test('wispFeed: defers CLOSE for a stream that received DATA in the same task', async () => {
	const { wispFeed } = await loadModules();
	const out = [];
	const feed = wispFeed((pkt) => out.push(pkt));

	const data1 = makePacket(0x02, 7, 4);
	const close1 = makePacket(0x04, 7);
	const after = makePacket(0x02, 8, 2);

	feed.push(data1);
	feed.push(close1);
	feed.push(after);
	assert.deepEqual(out, [data1]);

	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(out, [data1, close1, after]);

	// flush delivers held packets immediately without waiting for timer
	const data2 = makePacket(0x02, 9, 1);
	const close2 = makePacket(0x04, 9);
	feed.push(data2);
	feed.push(close2);
	assert.equal(out.length, 4);
	feed.flush();
	assert.deepEqual(out.slice(3), [data2, close2]);
});

test('shareGeometry and sharedGeometry: freezes snapshot and sanitizes invalid values', async () => {
	const { shareGeometry, sharedGeometry } = await loadModules();
	const target = {};
	assert.equal(sharedGeometry(target), undefined);

	shareGeometry(target, {
		chrome: [8, Number.NaN],
		frames: [[10, 20, Number.POSITIVE_INFINITY, 40], null, [1, 2]],
	});

	const geo = sharedGeometry(target);
	assert.equal(Object.isFrozen(geo), true);
	assert.equal(Object.isFrozen(geo.chrome), true);
	assert.equal(Object.isFrozen(geo.frames), true);
	assert.deepEqual(geo.chrome, [8, 0]);
	assert.deepEqual(geo.frames, [[10, 20, 0, 40], null, null]);
});
