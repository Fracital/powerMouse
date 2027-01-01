import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const apiSrc = fs.readFileSync(
	path.resolve('src/extensions/runtime/api.ts'),
	'utf8',
);
const apiStart = apiSrc.indexOf('const RGB_RE =');
const apiEnd = apiSrc.indexOf('\nfunction imageDataUrl(');
assert.ok(apiStart >= 0 && apiEnd > apiStart, 'api toArray not found');
const apiBuilt = esbuild.transformSync(
	`${apiSrc.slice(apiStart, apiEnd)}\nexport { toArray };`,
	{ loader: 'ts', target: 'es2022' },
);
const { toArray } = await import(
	`data:text/javascript;base64,${Buffer.from(apiBuilt.code).toString('base64')}`
);

const ctrlSrc = fs.readFileSync(
	path.resolve('src/controller/extensions.ts'),
	'utf8',
);
const ctrlHexStart = ctrlSrc.indexOf('function rgbaOfHex(');
const ctrlEnd = ctrlSrc.indexOf('\n/** white or #202124');
assert.ok(ctrlHexStart >= 0 && ctrlEnd > ctrlHexStart, 'ctrl rgbaOf not found');
const ctrlBuilt = esbuild.transformSync(
	`${ctrlSrc.slice(ctrlHexStart, ctrlEnd)}\nexport { rgbaOf };`,
	{ loader: 'ts', target: 'es2022' },
);
const { rgbaOf } = await import(
	`data:text/javascript;base64,${Buffer.from(ctrlBuilt.code).toString('base64')}`
);

test('extensions/runtime/api.ts toArray parses hex, rgb, rgba, and slash syntax', () => {
	assert.deepEqual(toArray(null), [0, 0, 0, 0]);
	assert.deepEqual(toArray('#f0a'), [255, 0, 170, 255]);
	assert.deepEqual(toArray('#11223380'), [0x11, 0x22, 0x33, 0x80]);
	assert.deepEqual(toArray('rgb(255, 128, 0)'), [255, 128, 0, 255]);
	assert.deepEqual(toArray('rgba(10, 20, 30, 0.5)'), [10, 20, 30, 128]);
	assert.deepEqual(toArray('rgb(10 20 30 / 0.25)'), [10, 20, 30, 64]);
	assert.deepEqual(toArray('notcolor'), [0, 0, 0, 255]);
});

test('controller/extensions.ts rgbaOf parses valid colors and rejects malformed ones', () => {
	assert.equal(rgbaOf(null), null);
	assert.deepEqual(rgbaOf('#0f0'), [0, 255, 0, 255]);
	assert.deepEqual(rgbaOf('rgb(255, 128, 0)'), [255, 128, 0, 255]);
	assert.deepEqual(rgbaOf('RGBA(10, 20, 30, 0.5)'), [10, 20, 30, 128]);
	assert.deepEqual(rgbaOf('rgb(10 20 30 / 0.25)'), [10, 20, 30, 64]);
	assert.equal(rgbaOf('rgb(1, 2)'), null);
	assert.equal(rgbaOf('rgb(a, 2, 3)'), null);
	assert.equal(rgbaOf('notcolor'), null);
	assert.deepEqual(rgbaOf('rgba(1, 2, 3, 1, 99)'), [1, 2, 3, 255]);
});
