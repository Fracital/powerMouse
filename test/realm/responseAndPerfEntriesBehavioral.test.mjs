import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualResponse,
				VirtualURL,
				VirtualPerformanceEntry,
				VirtualPerformanceMark,
				VirtualPerformanceMeasure,
			} from './src/realm/mdnWebPlatform.ts';`,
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

describe('src/realm/mdnWebPlatform.ts VirtualResponse and performance entries behavioral', () => {
	test('VirtualResponse validates status, clones before consumption, and implements error/redirect/json helpers', async () => {
		const { VirtualResponse, VirtualURL } = await loadWebPlatform();

		assert.throws(() => new VirtualResponse(null, { status: 199 }), RangeError);
		assert.throws(
			() => new VirtualResponse('body', { status: 204 }),
			/null body status/,
		);

		const res = VirtualResponse.json({ ok: true }, { status: 201 });
		assert.equal(res.status, 201);
		assert.equal(res.ok, true);
		assert.equal(res.headers.get('content-type'), 'application/json');

		const copy = res.clone();
		assert.deepEqual(await res.json(), { ok: true });
		assert.equal(res.bodyUsed, true);
		assert.throws(() => res.clone(), /already used/);
		assert.equal(await copy.text(), '{"ok":true}');

		assert.throws(
			() => VirtualResponse.json(undefined),
			/not JSON serializable/,
		);

		const err = VirtualResponse.error();
		assert.equal(err.type, 'error');
		assert.equal(err.status, 0);
		assert.equal(err.ok, false);

		const redir = VirtualResponse.redirect(
			new VirtualURL('https://example.com/next'),
			307,
		);
		assert.equal(redir.status, 307);
		assert.equal(redir.headers.get('location'), 'https://example.com/next');
		assert.throws(
			() => VirtualResponse.redirect('https://example.com', 200),
			RangeError,
		);
	});

	test('VirtualPerformanceEntry, Mark, and Measure clone detail and serialize toJSON', async () => {
		const {
			VirtualPerformanceEntry,
			VirtualPerformanceMark,
			VirtualPerformanceMeasure,
		} = await loadWebPlatform();

		const base = new VirtualPerformanceEntry('paint', 'paint', 12, 3);
		assert.deepEqual(base.toJSON(), {
			name: 'paint',
			entryType: 'paint',
			startTime: 12,
			duration: 3,
		});

		const detail = { count: 1 };
		const mark = new VirtualPerformanceMark('m1', { startTime: 5, detail });
		detail.count = 99;
		assert.deepEqual(mark.toJSON(), {
			name: 'm1',
			entryType: 'mark',
			startTime: 5,
			duration: 0,
			detail: { count: 1 },
		});

		const measure = new VirtualPerformanceMeasure('dur', 5, 10, { ok: true });
		assert.deepEqual(measure.toJSON(), {
			name: 'dur',
			entryType: 'measure',
			startTime: 5,
			duration: 10,
			detail: { ok: true },
		});
	});
});
