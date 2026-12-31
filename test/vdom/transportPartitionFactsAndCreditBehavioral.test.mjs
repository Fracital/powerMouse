import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-transport-pfc-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outPart = join(outDir, 'networkPartition.mjs');
	const outFacts = join(outDir, 'responseFacts.mjs');
	const outCredit = join(outDir, 'streamCredit.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/transport/networkPartition.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outPart,
		}),
		esbuild.build({
			entryPoints: ['src/transport/responseFacts.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outFacts,
		}),
		esbuild.build({
			entryPoints: ['src/transport/streamCredit.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCredit,
		}),
	]);
	const [part, facts, credit] = await Promise.all([
		import(pathToFileURL(outPart).href),
		import(pathToFileURL(outFacts).href),
		import(pathToFileURL(outCredit).href),
	]);
	return {
		part,
		facts,
		credit,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeInfoPacket(extensions, streamId = 0) {
	let len = 7;
	for (const [, payload] of extensions) len += 5 + payload.length;
	const out = new Uint8Array(len);
	out[0] = 0x05; // INFO
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out[5] = 2; // version major
	out[6] = 0; // version minor
	let at = 7;
	for (const [id, payload] of extensions) {
		out[at] = id;
		out[at + 1] = payload.length & 0xff;
		out[at + 2] = (payload.length >>> 8) & 0xff;
		out[at + 3] = (payload.length >>> 16) & 0xff;
		out[at + 4] = (payload.length >>> 24) & 0xff;
		out.set(payload, at + 5);
		at += 5 + payload.length;
	}
	return out;
}

test('transport networkPartition, responseFacts, and streamCredit behavioral', async () => {
	const { part, facts, credit, cleanup } = await loadModules();
	try {
		// networkPartition
		assert.equal(part.NETWORK_PARTITION, '$stomp$network');
		assert.equal(part.networkPartitionName(null, null, false), 'opaque');
		assert.equal(
			part.networkPartitionName('https://a.test', 'https://a.test', false),
			'https://a.test same-site',
		);
		assert.equal(
			part.networkPartitionName('https://a.test', 'https://b.test', false),
			'https://a.test cross-site',
		);
		assert.equal(
			part.networkPartitionName('https://a.test', 'https://a.test', true),
			'https://a.test cross-site',
		);
		assert.equal(
			part.networkPartitionName(null, 'https://f.test', false),
			'https://f.test same-site',
		);

		// responseFacts: chromeProtocol
		assert.equal(facts.chromeProtocol('2'), 'h2');
		assert.equal(facts.chromeProtocol('h2'), 'h2');
		assert.equal(facts.chromeProtocol('HTTP/2.0'), 'h2');
		assert.equal(facts.chromeProtocol('1.1'), 'http/1.1');
		assert.equal(facts.chromeProtocol('3'), 'h3');
		assert.equal(facts.chromeProtocol(' http/1.0 '), 'http/1.0');
		assert.equal(facts.chromeProtocol('http/0.9'), 'http/0.9');
		assert.equal(facts.chromeProtocol('unknown'), null);
		assert.equal(facts.chromeProtocol(42), null);

		// responseFacts: connectionTimes & laterConnection
		assert.equal(facts.connectionTimes(null), null);
		assert.equal(facts.connectionTimes({ reused: 'yes' }), null);
		const ct = facts.connectionTimes({
			reused: false,
			dnsStart: 1,
			dnsEnd: 2.5,
			connectStart: -1,
			secureStart: Number.NaN,
			connectEnd: Number.POSITIVE_INFINITY,
			requestStart: 10,
		});
		assert.deepEqual(ct, {
			reused: false,
			dnsStart: 1,
			dnsEnd: 2.5,
			requestStart: 10,
		});
		assert.deepEqual(facts.laterConnection(ct, 5), {
			reused: false,
			dnsStart: 6,
			dnsEnd: 7.5,
			requestStart: 15,
		});

		// responseFacts: encodedBytesOf, withoutEncodedBytes, changedResponse
		const counter = () => 123;
		const resp = { status: 200, headers: [] };
		Object.defineProperty(resp, 'encodedBytes', {
			value: counter,
			enumerable: false,
			configurable: true,
		});
		assert.equal(facts.encodedBytesOf(resp), counter);
		const [stripped, fn] = facts.withoutEncodedBytes(resp);
		assert.equal(fn, counter);
		assert.equal('encodedBytes' in stripped, false);
		const updated = facts.changedResponse(resp, { status: 201 });
		assert.equal(updated.status, 201);
		assert.equal(facts.encodedBytesOf(updated), counter);
		assert.equal(Object.keys(updated).includes('encodedBytes'), false);

		// responseFacts: notingFacts proxy preserves private-field `this` and notes facts
		class FakeTransport {
			#tag = 'ok';
			async request() {
				const headers = [['content-type', 'text/plain']];
				return {
					status: 200,
					headers,
					httpVersion: '2',
					connection: { reused: true, requestStart: 3.2 },
					encodedBytes: counter,
					body: null,
				};
			}
			getTag() {
				return this.#tag;
			}
		}
		const wrapped = facts.notingFacts(new FakeTransport());
		assert.equal(wrapped.getTag(), 'ok');
		const got = await wrapped.request(
			new URL('https://example.com'),
			'GET',
			null,
			[],
			undefined,
		);
		const noted = facts.factsOf(got.headers);
		assert.equal(noted?.protocol, 'h2');
		assert.deepEqual(noted?.connection, { reused: true, requestStart: 3.2 });
		assert.equal(noted?.encodedBytes, counter);

		// responseFacts: connectionMark & readConnectionMark
		const reusedMark = facts.connectionMark({
			reused: true,
			requestStart: 4.26,
		});
		assert.equal(reusedMark, 'r_4.3');
		assert.deepEqual(facts.readConnectionMark(reusedMark), {
			reused: true,
			requestStart: 4.3,
		});
		assert.equal(facts.readConnectionMark('r_1_2'), null);
		const fullTimes = {
			reused: false,
			dnsStart: 1,
			dnsEnd: 2,
			connectStart: 3,
			secureStart: 4,
			connectEnd: 5,
			requestStart: 6,
		};
		const fullMark = facts.connectionMark(fullTimes);
		assert.equal(fullMark, '1_2_3_4_5_6');
		assert.deepEqual(facts.readConnectionMark(fullMark), fullTimes);
		assert.equal(facts.readConnectionMark('1_2_3'), null);

		// streamCredit: namesStreamCredit & serverStreamLimit
		const infoWithCredit = makeInfoPacket([
			[credit.STREAM_CREDIT, new Uint8Array(0)],
			[credit.STREAM_LIMIT, new Uint8Array([16, 0, 0, 0])],
		]);
		assert.equal(credit.namesStreamCredit(infoWithCredit), true);
		assert.equal(credit.serverStreamLimit(infoWithCredit), 16);
		assert.equal(
			credit.namesStreamCredit(
				makeInfoPacket([[credit.STREAM_CREDIT, new Uint8Array(0)]], 1),
			),
			false,
		);
		assert.equal(
			credit.serverStreamLimit(
				makeInfoPacket([[credit.STREAM_LIMIT, new Uint8Array([0, 0, 0, 0])]]),
			),
			null,
		);

		// streamCredit: StreamCreditWatch lifecycle & relayCredit selection
		const w1 = new credit.StreamCreditWatch();
		assert.equal(credit.relayCredit.on, false);
		w1.fromServer(infoWithCredit);
		w1.fromClient(infoWithCredit);
		assert.equal(w1.on, true);
		assert.equal(credit.relayCredit.on, true);

		const w2 = new credit.StreamCreditWatch();
		// Unsettled w2 does not change relayCredit.on
		assert.equal(credit.relayCredit.on, true);
		w2.fromServer(new Uint8Array([0x02, 0, 0, 0, 0])); // v1 CONTINUE
		assert.equal(w2.on, false);
		assert.equal(credit.relayCredit.on, false);
		w2.end();
		assert.equal(credit.relayCredit.on, true);
		w1.end();
		assert.equal(credit.relayCredit.on, false);

		// streamCredit: watchCredit pipes streams and updates relayCredit
		const written = [];
		const watched = credit.watchCredit(
			new ReadableStream({
				start(controller) {
					controller.enqueue(infoWithCredit.buffer.slice(0));
					controller.close();
				},
			}),
			new WritableStream({
				write(chunk) {
					written.push(chunk);
				},
			}),
		);
		const rdr = watched.read.getReader();
		const step1 = await rdr.read();
		assert.equal(step1.done, false);
		const wrt = watched.write.getWriter();
		await wrt.write(infoWithCredit);
		assert.equal(credit.relayCredit.on, true);
		assert.equal(written.length, 1);
		await wrt.close();
		assert.equal(credit.relayCredit.on, false);
	} finally {
		cleanup();
	}
});
