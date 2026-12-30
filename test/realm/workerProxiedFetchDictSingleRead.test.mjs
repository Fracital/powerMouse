import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerPlatformApis proxiedFetch reads init.headers and init.body once', () => {
	const src = fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	assert.doesNotMatch(
		src,
		/init&&init\.headers\?\(isReq\?mergeHeaders\(input\.headers,init\.headers\)/,
	);
	assert.doesNotMatch(
		src,
		/init&&init\.body!==undefined\?init\.body:undefined/,
	);
	assert.match(src, /var initHeaders=init\?init\.headers:undefined;/);
	assert.match(src, /var rawBody=init\?init\.body:undefined;/);
});
