import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('inject/dom and inject/worker avoid unbounded push(...arr) spreads', async () => {
	const [nav, copies, workerClient] = await Promise.all([
		readFile('src/inject/dom/calledNavigation.ts', 'utf8'),
		readFile('src/inject/dom/uncontrolledCopies.ts', 'utf8'),
		readFile('src/inject/worker/Client.ts', 'utf8'),
	]);
	assert.doesNotMatch(nav, /gone\.push\(\.\.\./);
	assert.doesNotMatch(copies, /\.push\(\.\.\.previous\.kept\)/);
	assert.doesNotMatch(workerClient, /preambleHeld\.push\(\.\.\.events\)/);
});
