import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('VirtualDOM and vdomWorker avoid unbounded push(...arr) spread calls', () => {
	const vdom = fs.readFileSync(
		new URL('../../src/vdom/VirtualDOM.ts', import.meta.url),
		'utf8',
	);
	assert.doesNotMatch(vdom, /_adoptedStyleSheetsRaw\.push\(\.\.\./);
	assert.doesNotMatch(vdom, /out\.push\(\.\.\.child\.getAnimations/);

	const worker = fs.readFileSync(
		new URL('../../src/vdom/vdomWorker.ts', import.meta.url),
		'utf8',
	);
	assert.doesNotMatch(worker, /names\.push\(\.\.\.extractBindingNames/);
});
