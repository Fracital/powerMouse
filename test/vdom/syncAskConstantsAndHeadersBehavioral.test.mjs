import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/syncAsk.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { SYNC_ANSWER_HEADER, SYNC_PROBE_HEADER, SYNC_ASK_MS } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#sync-ask-w790`
);

const builtMsgs = await esbuild.build({
	entryPoints: [`${root}src/transport/messages.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { SYNC_KICK_MS } = await import(
	`data:text/javascript;base64,${Buffer.from(builtMsgs.outputFiles[0].text).toString('base64')}#sync-kick-w790`
);

test('syncAsk exports distinct lowercase headers and wait timeout below SYNC_KICK_MS', () => {
	assert.equal(SYNC_ANSWER_HEADER, 'x-stomp-sync-answer');
	assert.equal(SYNC_PROBE_HEADER, 'x-stomp-sync-probe');
	assert.notEqual(SYNC_ANSWER_HEADER, SYNC_PROBE_HEADER);
	assert.equal(SYNC_ANSWER_HEADER, SYNC_ANSWER_HEADER.toLowerCase());
	assert.equal(SYNC_PROBE_HEADER, SYNC_PROBE_HEADER.toLowerCase());

	assert.equal(typeof SYNC_ASK_MS, 'number');
	assert.ok(SYNC_ASK_MS > 0);
	assert.ok(SYNC_ASK_MS < SYNC_KICK_MS);
});
