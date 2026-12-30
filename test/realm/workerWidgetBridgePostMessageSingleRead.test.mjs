import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerWidgetBridge() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/workerWidgetBridge.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parsePostMessageArgs reads targetOrigin and transfer options once each', async () => {
	const { parsePostMessageArgs } = await loadWorkerWidgetBridge();

	let targetOriginReads = 0;
	let transferReads = 0;
	const transferred = [{ id: 1 }];
	const options = {
		get targetOrigin() {
			targetOriginReads++;
			return targetOriginReads === 1
				? 'https://example.com'
				: 'https://bad.invalid';
		},
		get transfer() {
			transferReads++;
			return transferReads === 1 ? transferred : [];
		},
	};

	const parsed = parsePostMessageArgs(options);
	assert.equal(targetOriginReads, 1);
	assert.equal(transferReads, 1);
	assert.equal(parsed.targetOrigin, 'https://example.com');
	assert.equal(parsed.transfer, transferred);

	let fallbackTransferReads = 0;
	const fallback = [{ id: 2 }];
	const parsedFallback = parsePostMessageArgs(
		{
			get targetOrigin() {
				return undefined;
			},
			get transfer() {
				fallbackTransferReads++;
				return undefined;
			},
		},
		fallback,
	);
	assert.equal(fallbackTransferReads, 1);
	assert.equal(parsedFallback.targetOrigin, '/');
	assert.equal(parsedFallback.transfer, fallback);
});
