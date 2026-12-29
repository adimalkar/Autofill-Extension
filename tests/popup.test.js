import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POPUP_JS_PATH = path.resolve(__dirname, '../extension/popup.js');
const POPUP_JS_SOURCE = fs.readFileSync(POPUP_JS_PATH, 'utf8');

function createPopupHarness({
    tab = { id: 1, url: 'https://jobs.lever.co/acme/123' },
    profile = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' },
    settings = { useHumanEmulation: true },
    stats = { totalFieldsFilled: 12, totalApplications: 3 },
    pingResponse = { status: 'ok' },
    autofillResponse = { success: true, filled: 4, total: 6 },
    statsUpdateError = null
} = {}) {
    function makeEl(id) {
        const classes = new Set();
        const listeners = new Map();
        return {
            id,
            textContent: '',
            innerHTML: '',
            disabled: false,
            checked: false,
            get className() {
                return Array.from(classes).join(' ');
            },
            set className(val) {
                classes.clear();
                for (const c of String(val).split(/\s+/).filter(Boolean)) classes.add(c);
            },
            classList: {
                add: (...names) => names.forEach((n) => classes.add(n)),
                remove: (...names) => names.forEach((n) => classes.delete(n)),
                toggle: (name, force) => {
                    if (force === undefined) {
                        if (classes.has(name)) classes.delete(name);
                        else classes.add(name);
                    } else if (force) {
                        classes.add(name);
                    } else {
                        classes.delete(name);
                    }
                },
                contains: (name) => classes.has(name)
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            async click() {
                const evt = { preventDefault() {} };
                for (const fn of listeners.get('click') || []) {
                    await fn(evt);
                }
            }
        };
    }

    const elements = new Map([
        ['autofillBtn', makeEl('autofillBtn')],
        ['settingsBtn', makeEl('settingsBtn')],
        ['humanMode', makeEl('humanMode')],
        ['statusDot', makeEl('statusDot')],
        ['statusText', makeEl('statusText')],
        ['siteType', makeEl('siteType')],
        ['result', makeEl('result')],
        ['profileName', makeEl('profileName')],
        ['profileEmail', makeEl('profileEmail')],
        ['profilePhone', makeEl('profilePhone')],
        ['profileLocation', makeEl('profileLocation')],
        ['helpLink', makeEl('helpLink')],
        ['statsLink', makeEl('statsLink')]
    ]);
    elements.get('autofillBtn').innerHTML = 'Autofill This Page';

    const docListeners = new Map();
    const document = {
        getElementById: (id) => elements.get(id) || null,
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        }
    };

    const tabMessages = [];
    const chrome = {
        runtime: {
            openOptionsPage() {},
            async sendMessage(msg) {
                if (msg.action === 'getProfile') return profile;
                if (msg.action === 'getSettings') return settings;
                if (msg.action === 'getStatistics') return stats;
                if (msg.action === 'updateStatistics') {
                    if (statsUpdateError) throw statsUpdateError;
                    return { success: true };
                }
                return { success: true };
            }
        },
        tabs: {
            create() {},
            async query() {
                return tab ? [tab] : [];
            },
            async sendMessage(tabId, msg) {
                tabMessages.push({ tabId, msg });
                if (msg.action === 'ping') return pingResponse;
                if (msg.action === 'autofill') return autofillResponse;
                return null;
            }
        }
    };

    const context = {
        document,
        chrome,
        URL,
        console: {
            log() {},
            warn() {},
            error() {}
        }
    };

    vm.runInNewContext(POPUP_JS_SOURCE, context, { filename: 'popup.js' });

    return {
        elements,
        tabMessages,
        async init() {
            for (const fn of docListeners.get('DOMContentLoaded') || []) {
                await fn();
            }
        }
    };
}

test('popup.js matches ATS hostnames on domain boundaries and handles unsupported URLs without pinging', async () => {
    const spoofed = createPopupHarness({
        tab: { id: 10, url: 'https://evil-workday.com/apply' }
    });
    await spoofed.init();
    assert.equal(spoofed.elements.get('siteType').textContent, 'Generic');

    const ashby = createPopupHarness({
        tab: { id: 11, url: 'https://jobs.ashbyhq.com/openai' }
    });
    await ashby.init();
    assert.equal(ashby.elements.get('siteType').textContent, 'Ashby');
    assert.equal(ashby.elements.get('statusText').textContent, 'Ready');

    const chromePage = createPopupHarness({
        tab: { id: 12, url: 'chrome://extensions/' }
    });
    await chromePage.init();
    assert.equal(chromePage.elements.get('siteType').textContent, 'Browser Page');
    assert.equal(chromePage.elements.get('statusText').textContent, 'Unsupported page');
    assert.equal(chromePage.tabMessages.length, 0);
});

test('popup.js guards missing responses, missing tab, null stats, and non-fatal stats update failures', async () => {
    const noTab = createPopupHarness({ tab: null });
    await noTab.init();
    await noTab.elements.get('autofillBtn').click();
    assert.equal(noTab.elements.get('statusText').textContent, 'No active tab');
    assert.match(noTab.elements.get('result').textContent, /No active tab/);

    const emptyResp = createPopupHarness({ autofillResponse: null });
    await emptyResp.init();
    await emptyResp.elements.get('autofillBtn').click();
    assert.equal(emptyResp.elements.get('statusText').textContent, 'Error');
    assert.match(emptyResp.elements.get('result').textContent, /No response/);

    const statsFail = createPopupHarness({
        autofillResponse: { success: true, filled: 3, total: 5 },
        statsUpdateError: new Error('storage quota'),
        stats: null,
        settings: null
    });
    await statsFail.init();
    await statsFail.elements.get('autofillBtn').click();
    assert.equal(statsFail.elements.get('statusText').textContent, 'Complete');
    assert.match(statsFail.elements.get('result').textContent, /Filled 3 of 5/);

    await statsFail.elements.get('statsLink').click();
    assert.match(statsFail.elements.get('result').textContent, /Filled 0 fields across 0 applications/);
});
