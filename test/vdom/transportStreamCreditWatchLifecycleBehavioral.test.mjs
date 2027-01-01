import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamCredit() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					STREAM_CREDIT,
					STREAM_LIMIT,
					UPLOAD_CREDIT,
					StreamCreditWatch,
					relayCredit,
				} from './src/transport/streamCredit.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeInfoPacket(extId) {
	// type(1)=0x05, stream(4)=0, version(2)=0,0, extId(1), extLen(4)=0
	const pkt = new Uint8Array(12);
	pkt[0] = 0x05;
	pkt[7] = extId;
	return pkt;
}

test('streamCredit constants and StreamCreditWatch lifecycle update relayCredit accurately', async () => {
	const {
		STREAM_CREDIT,
		STREAM_LIMIT,
		UPLOAD_CREDIT,
		StreamCreditWatch,
		relayCredit,
	} = await loadStreamCredit();

	assert.equal(STREAM_CREDIT, 0xe2);
	assert.equal(STREAM_LIMIT, 0xe3);
	assert.equal(UPLOAD_CREDIT, 0xe4);
	assert.equal(relayCredit.on, false);

	// Client packet before server speaks is ignored
	const w1 = new StreamCreditWatch();
	w1.fromClient(makeInfoPacket(STREAM_CREDIT));
	assert.equal(w1.settled, 0);
	assert.equal(w1.on, false);

	// Server + client both advertise STREAM_CREDIT -> settled and on
	w1.fromServer(makeInfoPacket(STREAM_CREDIT));
	assert.equal(w1.settled, 0);
	w1.fromClient(makeInfoPacket(STREAM_CREDIT));
	assert.ok(w1.settled > 0);
	assert.equal(w1.on, true);
	assert.equal(relayCredit.on, true);

	// A newer v1 connection without credit overrides relayCredit once settled
	const w2 = new StreamCreditWatch();
	const v1Continue = new Uint8Array([0x03, 0, 0, 0, 0]);
	w2.fromServer(v1Continue);
	assert.ok(w2.settled > w1.settled);
	assert.equal(w2.on, false);
	assert.equal(relayCredit.on, false);

	// Ending w2 falls back to still-open w1
	w2.end();
	assert.equal(relayCredit.on, true);

	// Ending w1 clears relayCredit back to false
	w1.end();
	assert.equal(relayCredit.on, false);
});
