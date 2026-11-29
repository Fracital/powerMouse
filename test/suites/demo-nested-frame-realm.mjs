// Run against the protected demo as well as the plain one:
// STOMP_DEMO_SITE="$PWD/build/demo-site" PARALLEL=1 npm test -- demo-nested-frame-realm
import {
	done,
	FIXTURE,
	launch,
	ok,
	openDemo,
	PROXY,
	submitLanding,
	waitActive,
} from '../lib.mjs';

// A walker loop holds the page's main thread forever, and every evaluate
// in it then waits forever too: give each step a deadline.
const within = (ms, promise) =>
	Promise.race([
		promise,
		new Promise((resolve, reject) =>
			setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms),
		),
	]);

const browser = await launch();
try {
	const page = await openDemo(browser, PROXY);
	await submitLanding(page, `${FIXTURE}pages/nested-frame-realm.html`);
	const frame = await within(
		30000,
		waitActive(page, () => document.body?.dataset.tree !== undefined, 20000),
	);
	ok(
		'a nested frame reads its frame tree',
		await within(
			5000,
			frame.evaluate(() => document.body.dataset.tree === 'true'),
		),
	);
	ok(
		'the host page still answers',
		await within(
			5000,
			page.evaluate(() => document.getElementById('logMsg').textContent),
		)
			.then(() => true)
			.catch(() => false),
	);
} catch (error) {
	ok('nested frame realm suite completes', false, String(error));
} finally {
	await within(10000, done(browser)).catch(() => process.exit(1));
}
