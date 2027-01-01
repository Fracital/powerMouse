import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadSeenImages() {
	const entry = path.join(ROOT, 'src/inject/dom/seenImages.ts');
	const messagesEntry = path.join(ROOT, 'src/transport/messages.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { seenImages } from ${JSON.stringify(entry)};\nexport { IMAGES_SEEN } from ${JSON.stringify(messagesEntry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/seenImages.ts observes incomplete images, posts IMAGES_SEEN, and disconnects once loaded', async () => {
	const { seenImages, IMAGES_SEEN } = await loadSeenImages();

	// null natives -> false
	assert.equal(
		seenImages({}, null, () => {}),
		false,
	);

	const observed = [];
	const unobserved = [];
	let disconnected = 0;
	let rafQueue = [];
	let observerCb = null;

	class FakeObserver {
		constructor(cb) {
			observerCb = cb;
		}
		observe(el) {
			observed.push(el);
		}
		unobserve(el) {
			unobserved.push(el);
		}
		disconnect() {
			disconnected++;
		}
	}

	const makeNatives = () => [
		(cb) => rafQueue.push(cb),
		FakeObserver,
		FakeObserver.prototype.observe,
		FakeObserver.prototype.unobserve,
		FakeObserver.prototype.disconnect,
		function () {
			return this.images;
		},
		function () {
			return this.length;
		},
		function () {
			return this.complete;
		},
		function () {
			return this.src;
		},
		function () {
			return this.target;
		},
		function () {
			return this.isIntersecting;
		},
	];

	const posted = [];
	const doneImg = { complete: true, src: 'https://a.example/done.png' };
	const waitImg = { complete: false, src: 'https://a.example/wait.png' };
	const emptySrcImg = { complete: false, src: '' };
	const doc = { readyState: 'complete', images: [doneImg] };
	const client = {
		global: { document: doc },
		postToWorker: (msg) => posted.push(msg),
	};

	// All images already loaded -> returns false without observing
	assert.equal(
		seenImages(client, makeNatives(), () => {}),
		false,
	);
	assert.equal(observed.length, 0);

	// Incomplete image starts watching
	doc.images.push(waitImg, emptySrcImg);
	assert.equal(
		seenImages(client, makeNatives(), () => {}),
		true,
	);
	if (rafQueue.length) {
		const next = rafQueue;
		rafQueue = [];
		for (const fn of next) fn();
	}
	assert.deepEqual(observed, [waitImg, emptySrcImg]);

	// Intersection reports incomplete non-empty src once and ignores non-intersecting/empty/complete
	observerCb([
		{ isIntersecting: false, target: waitImg },
		{ isIntersecting: true, target: doneImg },
		{ isIntersecting: true, target: emptySrcImg },
		{ isIntersecting: true, target: waitImg },
	]);
	assert.deepEqual(unobserved, [doneImg, emptySrcImg, waitImg]);
	assert.deepEqual(posted, [{ [IMAGES_SEEN]: ['https://a.example/wait.png'] }]);

	// Once all images complete, raf ticks disconnect the observer
	waitImg.complete = true;
	emptySrcImg.complete = true;
	let safety = 10;
	while (rafQueue.length && safety-- > 0) {
		const next = rafQueue;
		rafQueue = [];
		for (const fn of next) fn();
	}
	assert.equal(disconnected, 1);
});
