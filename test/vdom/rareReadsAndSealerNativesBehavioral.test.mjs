import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('rareReads viewportSegments freezes one DOMRect and opaqueRefusal formats SecurityErrors', async () => {
	const { viewportSegments, opaqueRefusal } = await load(
		'src/inject/dom/rareReads.ts',
	);
	class FakeDOMRect {
		constructor(x, y, width, height) {
			this.x = x;
			this.y = y;
			this.width = width;
			this.height = height;
		}
	}
	const g = {
		Object,
		Array,
		DOMRect: FakeDOMRect,
		DOMException,
		innerWidth: 1440,
		innerHeight: 900,
	};
	const segs = viewportSegments(g);
	assert.equal(Object.isFrozen(segs), true);
	assert.equal(segs.length, 1);
	assert.equal(segs[0].width, 1440);
	assert.equal(segs[0].height, 900);

	const lsErr = opaqueRefusal(g, 'localStorage');
	assert.equal(lsErr.name, 'SecurityError');
	assert.ok(lsErr.message.includes('localStorage'));

	const setCookieErr = opaqueRefusal(g, 'cookie', true);
	assert.ok(setCookieErr.message.includes("Failed to set the 'cookie'"));

	const idbErr = opaqueRefusal(g, 'open');
	assert.ok(
		idbErr.message.includes("Failed to execute 'open' on 'IDBFactory'"),
	);
});

test('sealerNatives returns null cleanly when Worker is unavailable', async () => {
	const { sealerNatives } = await load('src/inject/dom/sealerNatives.ts');
	assert.equal(sealerNatives, null);
});
