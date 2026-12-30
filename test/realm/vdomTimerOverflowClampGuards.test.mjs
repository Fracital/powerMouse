import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const workerDomBridge = fs.readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
const resumableRuntime = fs.readFileSync(
	'src/vdom/ResumableRuntime.ts',
	'utf8',
);

test('WorkerDomBridge AbortSignal.timeout clamps delay to signed 32-bit max', () => {
	assert.ok(
		workerDomBridge.includes('const delay = Math.min(rawMs, 0x7fffffff);'),
		'expected 0x7fffffff clamp on AbortSignal.timeout delay',
	);
});

test('ResumableRuntime clamps ssrBudgetMs and timeoutMs to signed 32-bit max', () => {
	assert.ok(
		resumableRuntime.includes('const ssrBudgetMs = Math.min(\n\t\t0x7fffffff,'),
		'expected 0x7fffffff clamp on ssrBudgetMs',
	);
	assert.ok(
		resumableRuntime.includes(
			'const timeoutMs = Math.min(0x7fffffff, perAssetTimeoutMs, remainingTotal);',
		),
		'expected 0x7fffffff clamp on subresource timeoutMs',
	);
});
