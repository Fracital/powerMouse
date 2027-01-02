// The permission warnings Chrome's install dialog lists ("It can:"), from a
// manifest, as Chromium makes them: its permission ids
// (chrome_api_permissions.cc, extensions_api_permissions.cc) and the
// message rules of chrome_permission_message_rules.cc, applied in order,
// each taking the ids it needs and the ones it absorbs, so "Read and change
// all your data on all websites" stands for tabs, webNavigation and every
// site too. The sites are the required host permissions and the content
// scripts' matches (PermissionsParser's required set: optional permissions
// ask later, and say nothing here); permission_message_util.cc names them.

/** one line of the dialog, with the lines below it (the sites of "a number of websites") */
export interface PermissionMessage {
	message: string;
	details: string[];
}

/** a manifest permission's id, where Chrome words one */
function permissionId(permission: string): string | undefined {
	switch (permission) {
		case 'debugger':
		case 'sessions':
		case 'history':
		case 'processes':
		case 'webNavigation':
		case 'declarativeWebRequest':
		case 'favicon':
		case 'topSites':
		case 'printing':
		case 'printingMetrics':
		case 'audioCapture':
		case 'videoCapture':
		case 'geolocation':
		case 'usb':
		case 'printerProvider':
		case 'bluetooth':
		case 'serial':
		case 'u2fDevices':
		case 'notifications':
		case 'networkingPrivate':
		case 'bookmarks':
		case 'readingList':
		case 'clipboardRead':
		case 'clipboardWrite':
		case 'desktopCapture':
		case 'downloads':
		case 'contentSettings':
		case 'documentScan':
		case 'input':
		case 'management':
		case 'mdns':
		case 'nativeMessaging':
		case 'privacy':
		case 'syncFileSystem':
		case 'tabGroups':
		case 'ttsEngine':
		case 'wallpaper':
		case 'platformKeys':
		case 'certificateProvider':
		case 'transientBackground':
		case 'webAuthenticationProxy':
			return permission;
		case 'tabs':
			return 'tab';
		case 'declarativeNetRequestFeedback':
			return 'dnrFeedback';
		case 'declarativeNetRequest':
			return 'dnr';
		case 'accessibilityFeatures.modify':
			return 'a11yModify';
		case 'accessibilityFeatures.read':
			return 'a11yRead';
		case 'fileSystem.write':
			return 'fileSystemWrite';
		case 'fileSystem.directory':
			return 'fileSystemDirectory';
		case 'networking.onc':
			return 'networkingOnc';
		case 'vpnProvider':
			return 'vpn';
		case 'downloads.open':
			return 'downloadsOpen';
		case 'identity.email':
			return 'identityEmail';
		case 'system.storage':
			return 'systemStorage';
		case 'enterprise.hardwarePlatform':
			return 'enterpriseHardwarePlatform';
		case 'enterprise.deviceAttributes':
			return 'enterpriseDeviceAttributes';
		case 'enterprise.webrtc':
			return 'enterpriseWebrtc';
		case 'enterprise.kioskInput':
			return 'enterpriseKioskInput';
		case 'enterprise.login':
			return 'enterpriseLogin';
		case 'enterprise.networkingAttributes':
			return 'enterpriseNetworkingAttributes';
		case 'enterprise.platformKeys':
			return 'enterprisePlatformKeys';
		case 'omnibox.directInput':
			return 'omniboxDirectInput';
		default:
			return undefined;
	}
}

/** the permissions that reach every site (kFlagImpliesFullURLAccess) */
function isFullUrlAccess(permission: string): boolean {
	return (
		permission === 'debugger' ||
		permission === 'pageCapture' ||
		permission === 'tabCapture' ||
		permission === 'proxy' ||
		permission === 'devtools'
	);
}

const ALL_HOSTS = 'Read and change all your data on all websites';
const HISTORY_READ = 'Read your browsing history';

/** [message, the ids it needs, the ids it absorbs], in Chromium's order */
type Rule = [string | 'hosts', string[], string[]];
const RULES: Rule[] = [
	['Access the page debugger backend', ['debugger'], []],
	[
		ALL_HOSTS,
		['hostsAll'],
		[
			'declarativeWebRequest',
			'dnrFeedback',
			'favicon',
			'host',
			'processes',
			'tab',
			'topSites',
			'webNavigation',
			'dnr',
			'webAuthenticationProxy',
		],
	],
	[
		ALL_HOSTS,
		['webAuthenticationProxy'],
		[
			'declarativeWebRequest',
			'dnrFeedback',
			'favicon',
			'host',
			'processes',
			'tab',
			'topSites',
			'webNavigation',
			'dnr',
		],
	],
	['hosts', ['host'], []],
	['Replace the page you see when opening a new tab', ['newTabPage'], []],
	['Use your microphone and camera', ['audioCapture', 'videoCapture'], []],
	['Use your microphone', ['audioCapture'], []],
	['Use your camera', ['videoCapture'], []],
	['Detect your physical location', ['geolocation'], []],
	[
		'Read and change your browsing history on all your signed-in devices',
		['history'],
		['dnrFeedback', 'favicon', 'processes', 'tab', 'topSites', 'webNavigation'],
	],
	[
		'Read your browsing history on all your signed-in devices',
		['tab', 'sessions'],
		['dnrFeedback', 'favicon', 'processes', 'topSites', 'webNavigation'],
	],
	[
		HISTORY_READ,
		['tab'],
		['dnrFeedback', 'favicon', 'processes', 'topSites', 'webNavigation'],
	],
	[
		HISTORY_READ,
		['processes'],
		['dnrFeedback', 'favicon', 'topSites', 'webNavigation'],
	],
	[HISTORY_READ, ['webNavigation'], ['dnrFeedback', 'favicon', 'topSites']],
	[HISTORY_READ, ['dnrFeedback'], ['favicon', 'topSites']],
	['Read the icons of the websites you visit', ['favicon'], []],
	['Read a list of your most frequently visited websites', ['topSites'], []],
	['Access your printers', ['printing'], []],
	['See your printing history', ['printingMetrics'], []],
	['Block parts of web pages', ['declarativeWebRequest'], []],
	['Block content on any page', ['dnr'], []],
	['Access USB devices from an unknown vendor', ['usb', 'printerProvider'], []],
	['Access your Bluetooth and Serial devices', ['bluetooth', 'serial'], []],
	[
		'Access information about Bluetooth devices paired with your system and discover nearby Bluetooth devices.',
		['bluetooth'],
		[],
	],
	['Access your serial devices', ['serial'], []],
	['Access your Universal 2nd Factor devices', ['u2fDevices'], []],
	['Display notifications', ['notifications'], []],
	[
		'Read and change your accessibility settings',
		['a11yModify', 'a11yRead'],
		[],
	],
	['Change your accessibility settings', ['a11yModify'], []],
	['Read your accessibility settings', ['a11yRead'], []],
	[
		'Write to files and folders that you open in the application',
		['fileSystemWrite', 'fileSystemDirectory'],
		[],
	],
	[
		'Read folders that you open in the application',
		['fileSystemDirectory'],
		[],
	],
	['Manage network connections', ['networkingOnc'], ['networkingPrivate']],
	['Manage network connections', ['networkingPrivate'], []],
	['Access your network traffic', ['vpn'], []],
	['homepage', ['homepage'], []],
	['searchProvider', ['searchProvider'], []],
	['startupPages', ['startupPages'], []],
	['Read and change your bookmarks', ['bookmarks'], []],
	['Read and change entries in the reading list', ['readingList'], []],
	[
		'Read and modify data you copy and paste',
		['clipboardRead', 'clipboardWrite'],
		[],
	],
	['Read data you copy and paste', ['clipboardRead'], []],
	['Modify data you copy and paste', ['clipboardWrite'], []],
	['Capture content of your screen', ['desktopCapture'], []],
	['Manage your downloads', ['downloads'], []],
	['Open downloaded files', ['downloadsOpen'], []],
	['Know your email address', ['identityEmail'], []],
	['Identify and eject storage devices', ['systemStorage'], []],
	[
		'Change and grant access to features such as geolocation, microphone, camera, cookies, etc., for all your websites and extensions, including this extension.',
		['contentSettings'],
		[],
	],
	[
		'Access document scanners attached via USB or on the local network',
		['documentScan'],
		[],
	],
	['Read and change anything you type', ['input'], []],
	['Manage your apps, extensions, and themes', ['management'], []],
	['Discover devices on your local network, like printers', ['mdns'], []],
	['Communicate with cooperating native applications', ['nativeMessaging'], []],
	['Change your privacy-related settings', ['privacy'], []],
	['Store data in your Google Drive account', ['syncFileSystem'], []],
	['View and manage your tab groups', ['tabGroups'], []],
	['Read all text spoken using synthesized speech', ['ttsEngine'], []],
	['Change your wallpaper', ['wallpaper'], []],
	['Use your client certificates', ['platformKeys'], []],
	['Provide certificates for authentication', ['certificateProvider'], []],
	[
		'Read the manufacturer and model of this computer',
		['enterpriseHardwarePlatform'],
		[],
	],
	[
		'See device information, such as its serial number or asset ID',
		['enterpriseDeviceAttributes'],
		[],
	],
	[
		'See which sites you call from and when your camera or microphone is used',
		['enterpriseWebrtc'],
		[],
	],
	['Change the system keyboard layout', ['enterpriseKioskInput'], []],
	['Exit managed guest sessions', ['enterpriseLogin'], []],
	[
		'See network information, such as your IP or MAC address',
		['enterpriseNetworkingAttributes'],
		[],
	],
	[
		'Perform security-related tasks for your organization, such as managing certificates and keys stored on the device',
		['enterprisePlatformKeys'],
		[],
	],
	[
		'Read and save keyboard input from the address bar',
		['omniboxDirectInput'],
		[],
	],
	[
		'Run in the background when requested by a cooperating native application',
		['transientBackground'],
		[],
	],
];

const ALL_PATTERN = { all: true } as const;

function stripPort(host: string): string {
	const len = host.length;
	if (len < 2) return host;
	const last = host.charCodeAt(len - 1);
	if (last === 42)
		return host.charCodeAt(len - 2) === 58 ? host.slice(0, len - 2) : host;
	if (last < 48 || last > 57) return host;
	let i = len - 2;
	while (i >= 0) {
		const c = host.charCodeAt(i);
		if (c < 48 || c > 57) break;
		i--;
	}
	return i >= 0 && host.charCodeAt(i) === 58 ? host.slice(0, i) : host;
}

/** what a manifest's match pattern names: its scheme and host (`*.x` for x and its subdomains), or every host */
function patternHost(
	pattern: string,
): { readonly all: true } | { scheme: string; host: string } | null {
	if (pattern === '<all_urls>') return ALL_PATTERN;
	const sep = pattern.indexOf('://');
	if (sep <= 0) return null;
	const rawScheme = pattern.slice(0, sep);
	let scheme: string;
	if (
		rawScheme === 'https' ||
		rawScheme === 'http' ||
		rawScheme === '*' ||
		rawScheme === 'file' ||
		rawScheme === 'chrome' ||
		rawScheme === 'ftp'
	) {
		scheme = rawScheme;
	} else {
		const c0 = rawScheme.charCodeAt(0) | 32;
		if (c0 < 97 || c0 > 122) return null;
		for (let i = 1; i < sep; i++) {
			const c = rawScheme.charCodeAt(i);
			if (
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 43 ||
				c === 46 ||
				c === 45
			)
				continue;
			return null;
		}
		scheme = rawScheme.toLowerCase();
	}
	if (scheme === 'file') return { scheme, host: '' };
	const hostStart = sep + 3;
	const slash = pattern.indexOf('/', hostStart);
	const hostPart =
		slash === -1 ? pattern.slice(hostStart) : pattern.slice(hostStart, slash);
	if (hostPart === '*' || (hostPart === '' && scheme !== 'chrome')) {
		return ALL_PATTERN;
	}
	// (a host with a port: the port says nothing here)
	const host = stripPort(hostPart).toLowerCase();
	if (host === '*' || (host === '' && scheme !== 'chrome')) return ALL_PATTERN;
	return { scheme, host };
}

function pushStrings(out: string[], value: unknown): void {
	if (!Array.isArray(value)) return;
	for (let i = 0; i < value.length; i++) {
		const item = value[i];
		if (typeof item === 'string') out.push(item);
	}
}

/** RcdBetterThan: com, then net, then org */
function betterRegistry(a: string, b: string): boolean {
	if (a === b) return false;
	if (a === 'com') return true;
	if (a === 'net') return b !== 'com';
	if (a === 'org') return b !== 'com' && b !== 'net';
	return false;
}

/**
 * The warnings of a manifest. `registry(host)` is the host's ICANN public
 * suffix ('' when it has none), which joins google.com and google.de into
 * one site as Chrome does and tells `*.co.uk` reaches every site
 */
export function permissionMessages(
	manifest: Record<string, unknown>,
	registry: (host: string) => string,
): PermissionMessage[] {
	const ids = new Set<string>();
	const patterns: string[] = [];
	const mv3 = Number(manifest.manifest_version) >= 3;
	if (Array.isArray(manifest.permissions)) {
		for (let i = 0; i < manifest.permissions.length; i++) {
			const permission = manifest.permissions[i];
			if (typeof permission !== 'string') continue;
			if (permission.includes('://') || permission === '<all_urls>') {
				// (an MV3 manifest's hosts go in host_permissions; Chrome drops
				// the ones in permissions)
				if (!mv3) patterns.push(permission);
				continue;
			}
			if (isFullUrlAccess(permission)) ids.add('hostsAll');
			const id = permissionId(permission);
			if (id) ids.add(id);
		}
	}
	pushStrings(patterns, manifest.host_permissions);
	if (Array.isArray(manifest.content_scripts)) {
		for (let i = 0; i < manifest.content_scripts.length; i++) {
			const script = manifest.content_scripts[i] as
				{ matches?: unknown } | null | undefined;
			if (script) pushStrings(patterns, script.matches);
		}
	}
	if (typeof manifest.devtools_page === 'string') ids.add('hostsAll');
	const overrides = manifest.chrome_url_overrides as
		Record<string, unknown> | undefined;
	if (overrides && typeof overrides.newtab === 'string') ids.add('newTabPage');
	// chrome_settings_overrides: the page or the search engine's host
	const settings = manifest.chrome_settings_overrides as
		Record<string, unknown> | undefined;
	const settingHost = (value: unknown) => {
		try {
			return new URL(String(value)).host;
		} catch (error) {
			return String(value);
		}
	};
	const parameters = new Map<string, string>();
	if (settings?.homepage) {
		ids.add('homepage');
		parameters.set('homepage', settingHost(settings.homepage));
	}
	const search = settings?.search_provider as
		Record<string, unknown> | undefined;
	if (search?.search_url) {
		ids.add('searchProvider');
		parameters.set('searchProvider', settingHost(search.search_url));
	}
	const startupPages = settings?.startup_pages;
	if (Array.isArray(startupPages)) {
		for (let i = 0; i < startupPages.length; i++) {
			const page = startupPages[i];
			if (typeof page === 'string') {
				ids.add('startupPages');
				parameters.set('startupPages', settingHost(page));
				break;
			}
		}
	}

	// the sites (GetDistinctHosts with the registry kept): a host and its
	// best registry, `*.` for a pattern of its subdomains
	const hosts = new Map<string, string>();
	for (const pattern of patterns) {
		const parsed = patternHost(pattern);
		if (!parsed) continue;
		if ('all' in parsed) {
			ids.add('hostsAll');
			continue;
		}
		if (parsed.scheme === 'file') continue;
		if (parsed.scheme === 'chrome') {
			if (parsed.host === 'favicon') ids.add('favicon');
			continue;
		}
		let host = parsed.host;
		const wildcard = host.startsWith('*.');
		const bare = wildcard ? host.slice(2) : host;
		const suffix = registry(bare);
		// a pattern of every name under a public suffix (*.com) reaches every site
		if (wildcard && suffix && suffix === bare) {
			ids.add('hostsAll');
			continue;
		}
		let rcd = '';
		if (suffix && bare.length > suffix.length) {
			rcd = suffix;
			host = host.slice(0, host.length - suffix.length);
		}
		const prev = hosts.get(host);
		if (prev === undefined || betterRegistry(rcd, prev)) hosts.set(host, rcd);
	}
	const siteSet = new Set<string>();
	for (const [name, rcd] of hosts) siteSet.add(name + rcd);
	const sites = new Array<string>(siteSet.size);
	let si = 0;
	let sitesSorted = true;
	for (const s of siteSet) {
		if (si > 0 && s < sites[si - 1]) sitesSorted = false;
		sites[si++] = s;
	}
	if (!sitesSorted) sites.sort();
	if (sites.length) ids.add('host');

	const messages: PermissionMessage[] = [];
	for (const [message, required, absorbed] of RULES) {
		if (!ids.size) break;
		let matched = true;
		for (let i = 0; i < required.length; i++) {
			if (!ids.has(required[i])) {
				matched = false;
				break;
			}
		}
		if (!matched) continue;
		for (let i = 0; i < required.length; i++) ids.delete(required[i]);
		for (let i = 0; i < absorbed.length; i++) ids.delete(absorbed[i]);
		if (message === 'hosts') messages.push(hostsMessage(sites));
		else if (message === 'homepage')
			messages.push({
				message: `Change your home page to: ${parameters.get('homepage')}`,
				details: [],
			});
		else if (message === 'searchProvider')
			messages.push({
				message: `Change your search settings to: ${parameters.get('searchProvider')}`,
				details: [],
			});
		else if (message === 'startupPages')
			messages.push({
				message: `Change your start page to: ${parameters.get('startupPages')}`,
				details: [],
			});
		else messages.push({ message, details: [] });
	}
	return messages;
}

/** HostListFormatter: up to three sites in the line, more below a line of their own */
function hostsMessage(sites: string[]): PermissionMessage {
	const inline = sites.length <= 3;
	const named = sites.map((site) =>
		site.startsWith('*.')
			? `${inline ? 'all' : 'All'} ${site.slice(2)} sites`
			: site,
	);
	if (named.length === 1)
		return { message: `Read and change your data on ${named[0]}`, details: [] };
	if (named.length === 2)
		return {
			message: `Read and change your data on ${named[0]} and ${named[1]}`,
			details: [],
		};
	if (named.length === 3)
		return {
			message: `Read and change your data on ${named[0]}, ${named[1]}, and ${named[2]}`,
			details: [],
		};
	return {
		message: 'Read and change your data on a number of websites',
		details: named,
	};
}
