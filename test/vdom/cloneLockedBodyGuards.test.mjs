import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerDomBridge and controller guard response.clone() against locked or used body', () => {
	const bridgeSrc = fs.readFileSync('src/vdom/WorkerDomBridge.ts', 'utf8');
	assert.ok(
		bridgeSrc.includes(
			"if (typeof res.clone === 'function' && !res.bodyUsed && !res.body?.locked)",
		),
	);

	const ctrlSrc = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.ok(
		ctrlSrc.includes(
			"typeof response.clone === 'function' &&\n\t\t\t\t\t\t!response.bodyUsed &&\n\t\t\t\t\t\t!response.body?.locked;",
		),
	);
});
