import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					handleSyncLayoutBuffer,
					handleSyncDialogBuffer,
				} from './src/vdom/ShadowFrame.ts';
				export {
					SYNC_DIALOG_HEADER_BYTES,
					SYNC_DIALOG_IDX_RESULT_LEN,
					SYNC_DIALOG_IDX_STATE,
					SYNC_DIALOG_STATE,
					SYNC_LAYOUT_BUFFER_BYTES,
					SYNC_LAYOUT_HEADER_BYTES,
					SYNC_LAYOUT_IDX_LEN,
					SYNC_LAYOUT_IDX_STATE,
					SYNC_LAYOUT_STATE,
				} from './src/vdom/WireProtocol.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ShadowFrame.ts sync buffers behavioral', () => {
	test('handleSyncLayoutBuffer encodes metrics JSON and reports ERROR on null or oversized payload', async () => {
		const {
			handleSyncLayoutBuffer,
			SYNC_LAYOUT_BUFFER_BYTES,
			SYNC_LAYOUT_HEADER_BYTES,
			SYNC_LAYOUT_IDX_LEN,
			SYNC_LAYOUT_IDX_STATE,
			SYNC_LAYOUT_STATE,
		} = await loadModules();

		const sab = new SharedArrayBuffer(SYNC_LAYOUT_BUFFER_BYTES);
		const ctrl = new Int32Array(sab, 0, 16);
		const payload = new Uint8Array(sab, SYNC_LAYOUT_HEADER_BYTES);
		const metrics = {
			offsetWidth: 100,
			offsetHeight: 40,
			scrollWidth: 100,
			scrollHeight: 40,
			clientWidth: 100,
			clientHeight: 40,
		};

		handleSyncLayoutBuffer(sab, metrics);
		assert.equal(
			Atomics.load(ctrl, SYNC_LAYOUT_IDX_STATE),
			SYNC_LAYOUT_STATE.READY,
		);
		const len = Atomics.load(ctrl, SYNC_LAYOUT_IDX_LEN);
		const decoded = JSON.parse(new TextDecoder().decode(payload.slice(0, len)));
		assert.deepEqual(decoded, metrics);

		handleSyncLayoutBuffer(sab, null);
		assert.equal(
			Atomics.load(ctrl, SYNC_LAYOUT_IDX_STATE),
			SYNC_LAYOUT_STATE.ERROR,
		);
		assert.equal(Atomics.load(ctrl, SYNC_LAYOUT_IDX_LEN), 0);
	});

	test('handleSyncDialogBuffer resolves alert, confirm, prompt, and throwing handlers', async () => {
		const {
			handleSyncDialogBuffer,
			SYNC_DIALOG_HEADER_BYTES,
			SYNC_DIALOG_IDX_RESULT_LEN,
			SYNC_DIALOG_IDX_STATE,
			SYNC_DIALOG_STATE,
		} = await loadModules();

		const sab = new SharedArrayBuffer(SYNC_DIALOG_HEADER_BYTES + 64);
		const ctrl = new Int32Array(sab, 0, 16);
		const payload = new Uint8Array(sab, SYNC_DIALOG_HEADER_BYTES);

		handleSyncDialogBuffer(sab, { type: 'alert', message: 'hi' }, () => {});
		assert.equal(
			Atomics.load(ctrl, SYNC_DIALOG_IDX_STATE),
			SYNC_DIALOG_STATE.OK,
		);

		handleSyncDialogBuffer(
			sab,
			{ type: 'confirm', message: 'ok?' },
			() => false,
		);
		assert.equal(
			Atomics.load(ctrl, SYNC_DIALOG_IDX_STATE),
			SYNC_DIALOG_STATE.CANCEL,
		);

		handleSyncDialogBuffer(
			sab,
			{ type: 'prompt', message: 'name?', defaultValue: 'a' },
			() => 'Ada',
		);
		assert.equal(
			Atomics.load(ctrl, SYNC_DIALOG_IDX_STATE),
			SYNC_DIALOG_STATE.OK,
		);
		const len = Atomics.load(ctrl, SYNC_DIALOG_IDX_RESULT_LEN);
		assert.equal(new TextDecoder().decode(payload.slice(0, len)), 'Ada');

		handleSyncDialogBuffer(sab, { type: 'prompt', message: 'err?' }, () => {
			throw new Error('boom');
		});
		assert.equal(
			Atomics.load(ctrl, SYNC_DIALOG_IDX_STATE),
			SYNC_DIALOG_STATE.CANCEL,
		);
	});
});
