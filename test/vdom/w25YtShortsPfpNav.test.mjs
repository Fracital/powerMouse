import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}w25-yt-shorts-pfp-nav-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { VirtualDocument } = await import(pathToFileURL(bundlePath).href);

const flushMicrotasks = () =>
	new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return doc;
}

describe('Wave 25 YouTube Shorts programmatic scroll event dispatch', () => {
	test('scrollTop change bumps _layoutMutationVersion, notifies _onScrollTo, and dispatches non-bubbling scroll event', async () => {
		const doc = makeDoc();
		const scroller = doc.createElement('div');
		scroller.id = 'shorts-container';
		doc.body.appendChild(scroller);

		const onScrollCalls = [];
		doc._onScrollTo = (nodeId, left, top) => {
			onScrollCalls.push({ nodeId, left, top });
		};

		const events = [];
		scroller.addEventListener('scroll', (ev) => {
			events.push({ type: ev.type, bubbles: ev.bubbles, target: ev.target });
		});
		const docEvents = [];
		doc.addEventListener('scroll', (ev) => docEvents.push(ev));

		const v0 = doc._layoutMutationVersion;
		scroller.scrollTop = 623;
		assert.equal(scroller.scrollTop, 623);
		assert.equal(doc._layoutMutationVersion, v0 + 1);
		assert.deepEqual(onScrollCalls, [
			{ nodeId: scroller.nodeId, left: undefined, top: 623 },
		]);

		await flushMicrotasks();
		assert.equal(events.length, 1);
		assert.equal(events[0].type, 'scroll');
		assert.equal(events[0].bubbles, false);
		assert.equal(events[0].target, scroller);
		assert.equal(docEvents.length, 0);
	});

	test('setting scrollTop to the same value does not queue scroll event or bump _layoutMutationVersion', async () => {
		const doc = makeDoc();
		const scroller = doc.createElement('div');
		doc.body.appendChild(scroller);

		let count = 0;
		scroller.addEventListener('scroll', () => {
			count++;
		});

		scroller.scrollTop = 0;
		const v0 = doc._layoutMutationVersion;
		await flushMicrotasks();
		assert.equal(count, 0);
		assert.equal(doc._layoutMutationVersion, v0);

		scroller.scrollTop = 500;
		await flushMicrotasks();
		assert.equal(count, 1);
		const v1 = doc._layoutMutationVersion;

		scroller.scrollTop = 500;
		await flushMicrotasks();
		assert.equal(count, 1);
		assert.equal(doc._layoutMutationVersion, v1);
	});

	test('coalesces scrollTop and scrollLeft updates in the same tick into one scroll event', async () => {
		const doc = makeDoc();
		const scroller = doc.createElement('div');
		doc.body.appendChild(scroller);

		let count = 0;
		scroller.addEventListener('scroll', () => {
			count++;
		});

		scroller.scrollLeft = 40;
		scroller.scrollTop = 623;
		await flushMicrotasks();
		assert.equal(count, 1);
	});

	test('documentElement/body scrollTop change dispatches bubbling scroll event on document', async () => {
		const doc = makeDoc();
		const events = [];
		doc.addEventListener('scroll', (ev) => {
			events.push({ type: ev.type, bubbles: ev.bubbles, target: ev.target });
		});

		doc.body.scrollTop = 300;
		assert.equal(doc.documentElement.scrollTop, 300);
		await flushMicrotasks();
		assert.equal(events.length, 1);
		assert.equal(events[0].type, 'scroll');
		assert.equal(events[0].bubbles, true);
		assert.equal(events[0].target, doc);
	});

	test('detached elements and disposed documents do not dispatch queued scroll events', async () => {
		const doc = makeDoc();
		const detached = doc.createElement('div');
		let detachedCount = 0;
		detached.addEventListener('scroll', () => detachedCount++);
		detached.scrollTop = 100;
		await flushMicrotasks();
		assert.equal(detachedCount, 0);

		const connected = doc.createElement('div');
		doc.body.appendChild(connected);
		let disposedCount = 0;
		connected.addEventListener('scroll', () => disposedCount++);
		connected.scrollTop = 200;
		doc.dispose();
		await flushMicrotasks();
		assert.equal(disposedCount, 0);
	});
});
