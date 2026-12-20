export interface UserAgentBrand {
	brand: string;
	version: string;
}

const HEADLESS_UA_RE = /HeadlessChrome\//g;
const HEADLESS_BRAND_RE = /HeadlessChrome/g;
const CHROME_VERSION_RE = /Chrome\/(\d+(?:\.\d+){3})/;
const ANDROID_RE = /\bAndroid\b/;

/** Replace the HeadlessChrome UA token with Chrome without altering OS fields. */
export function normalizeHeadlessUA(ua: string): string {
	return ua.includes('HeadlessChrome/')
		? ua.replace(HEADLESS_UA_RE, 'Chrome/')
		: ua;
}

/** Replace the HeadlessChrome client-hint brand with Google Chrome. */
export function normalizeHeadlessBrand(brand: string): string {
	return brand.includes('HeadlessChrome')
		? brand.replace(HEADLESS_BRAND_RE, 'Google Chrome')
		: brand;
}

/** One coherent Chrome identity for JavaScript and the network stack. */
export interface UserAgentIdentity {
	userAgent: string;
	appVersion: string;
	major: string;
	fullVersion: string;
	platform: string;
	mobile: boolean;
	brands: UserAgentBrand[];
	fullVersionList: UserAgentBrand[];
	uaPlatform: 'Linux' | 'Android';
	platformVersion: string;
	architecture: string;
	bitness: string;
	model: string;
	wow64: false;
	formFactors: ['Desktop' | 'Mobile'];
}

/**
 * Resolve the configured Chrome UA without consulting the host browser. An
 * Android UA selects Chrome for Android; every other Chrome UA selects the
 * Linux desktop identity. The model is deliberately unknown, never the host's.
 */
export function userAgentIdentity(userAgent: string): UserAgentIdentity {
	const match = CHROME_VERSION_RE.exec(userAgent);
	if (!match)
		throw new TypeError(
			'Stomp userAgent must contain Chrome/<full version>, for example Chrome/158.0.0.0',
		);
	const fullVersion = match[1];
	const major = fullVersion.slice(0, fullVersion.indexOf('.'));
	const mobile = ANDROID_RE.test(userAgent);
	const brands = [
		{ brand: 'Not/A)Brand', version: '8' },
		{ brand: 'Chromium', version: major },
		{ brand: 'Google Chrome', version: major },
	];
	return {
		userAgent,
		appVersion: userAgent.slice(userAgent.indexOf('/') + 1),
		major,
		fullVersion,
		platform: mobile ? 'Linux armv8l' : 'Linux x86_64',
		mobile,
		brands,
		fullVersionList: [
			{ brand: 'Not/A)Brand', version: '8.0.0.0' },
			{ brand: 'Chromium', version: fullVersion },
			{ brand: 'Google Chrome', version: fullVersion },
		],
		uaPlatform: mobile ? 'Android' : 'Linux',
		platformVersion: mobile ? '10.0.0' : '',
		architecture: mobile ? '' : 'x86',
		bitness: mobile ? '' : '64',
		model: '',
		wow64: false,
		formFactors: [mobile ? 'Mobile' : 'Desktop'],
	};
}
