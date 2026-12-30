import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerPlatformApis onProxyMessage validates integer HTTP status in 200..599', () => {
	const src = fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	assert.match(
		src,
		/var status=typeof msg\.status==='number'&&Number\.isInteger\(msg\.status\)&&msg\.status>=200&&msg\.status<=599\?msg\.status:200;/,
	);
	assert.match(src, /var isNull=status===204\|\|status===205\|\|status===304;/);
});
