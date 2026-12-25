import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_JS_PATH = path.resolve(__dirname, '../extension/background.js');
const BACKGROUND_JS_SOURCE = fs.readFileSync(BACKGROUND_JS_PATH, 'utf8');

function createBackgroundHarness({
    syncData = {},
    sessionData = {},
    includeDebugger = true,
    debuggerImpl = null,
    fetchImpl = null,
    includeContextMenus = true
} = {}) {
    const syncStore = structuredClone(syncData);
    const sessionStore = structuredClone(sessionData);

    const messageListeners = [];
    const installedListeners = [];
    const startupListeners = [];
    const contextMenuListeners = [];
    const sentTabMessages = [];
    const createdTabs = [];
    const createdMenus = [];
    const executedScripts = [];

    const chrome = {
        storage: {
            sync: {
                async get(key) {
                    return { [key]: syncStore[key] };
                },
                async set(obj) {
                    Object.assign(syncStore, structuredClone(obj));
                }
            },
            session: {
                async get(key) {
                    return { [key]: sessionStore[key] };
                },
                async set(obj) {
                    Object.assign(sessionStore, structuredClone(obj));
                }
            }
        },
        runtime: {
            getURL: (p) => `chrome-extension://test-id/${p}`,
            onMessage: {
                addListener(fn) {
                    messageListeners.push(fn);
                }
            },
            onInstalled: {
                addListener(fn) {
                    installedListeners.push(fn);
                }
            },
            onStartup: {
                addListener(fn) {
                    startupListeners.push(fn);
                }
            }
        },
        tabs: {
            create(opts) {
                createdTabs.push(opts);
            },
            sendMessage(tabId, msg) {
                sentTabMessages.push({ tabId, msg });
            }
        },
        scripting: {
            async executeScript(opts) {
                executedScripts.push(opts);
            }
        }
    };

    if (includeDebugger) {
        chrome.debugger = debuggerImpl || {
            async attach() {},
            async sendCommand() {
                return { result: { value: { x: 10, y: 20 } } };
            },
            async detach() {}
        };
    }

    if (includeContextMenus) {
        chrome.contextMenus = {
            create(opts) {
                createdMenus.push(opts);
            },
            onClicked: {
                addListener(fn) {
                    contextMenuListeners.push(fn);
                }
            }
        };
    }

    const fetchFn = fetchImpl || (async () => {
        throw new Error('Unexpected fetch call');
    });

    const context = {
        chrome,
        fetch: fetchFn,
        console: {
            log() {},
            warn() {},
            error() {}
        },
        setInterval,
        clearInterval,
        Date,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Error,
        JSON,
        encodeURIComponent
    };

    vm.runInNewContext(BACKGROUND_JS_SOURCE, context, { filename: 'background.js' });

    function sendMessage(request, sender = {}) {
        return new Promise((resolve) => {
            const ret = messageListeners[0](request, sender, (res) => resolve(structuredClone(res)));
            if (ret === false) {
                // Synchronous sendResponse already invoked
            }
        });
    }

    return {
        syncStore,
        sessionStore,
        sendMessage,
        contextMenuListeners,
        sentTabMessages: () => structuredClone(sentTabMessages),
        createdMenus,
        executedScripts
    };
}

test('trustedClick safely JSON-serializes selectors, validates inputs, handles missing debugger, and detaches on error', async () => {
    const calls = [];
    const debuggerImpl = {
        async attach(target, version) {
            calls.push(['attach', target.tabId, version]);
        },
        async sendCommand(target, method, params) {
            calls.push(['cmd', target.tabId, method, params]);
            if (method === 'Runtime.evaluate') {
                return { result: { value: { x: 50, y: 75 } } };
            }
            return {};
        },
        async detach(target) {
            calls.push(['detach', target.tabId]);
        }
    };

    const h = createBackgroundHarness({ debuggerImpl });
    const maliciousSelector = "input[name='a'); alert(1); //";
    const okRes = await h.sendMessage({ action: 'trustedClick', selector: maliciousSelector }, { tab: { id: 0 } });
    assert.deepEqual(okRes, { success: true });

    const evalCall = calls.find((c) => c[0] === 'cmd' && c[2] === 'Runtime.evaluate');
    assert.ok(evalCall, 'Expected Runtime.evaluate call');
    assert.equal(evalCall[1], 0, 'Should preserve tabId 0 instead of falling back');
    assert.ok(
        evalCall[3].expression.includes(`document.querySelector(${JSON.stringify(maliciousSelector)})`),
        'Selector must be JSON-serialized inside Runtime.evaluate expression'
    );
    assert.equal(calls.at(-1)[0], 'detach');

    // Validation failures should not attach debugger
    calls.length = 0;
    assert.equal((await h.sendMessage({ action: 'trustedClick', tabId: -1, selector: '#a' })).success, false);
    assert.equal((await h.sendMessage({ action: 'trustedClick', tabId: 1, selector: '   ' })).success, false);
    assert.equal((await h.sendMessage({ action: 'trustedClick', tabId: 1, selector: null })).success, false);
    assert.equal(calls.length, 0);

    // Detaches cleanly when Runtime.evaluate returns null (element not found)
    const notFoundCalls = [];
    const hNotFound = createBackgroundHarness({
        debuggerImpl: {
            async attach() { notFoundCalls.push('attach'); },
            async sendCommand() { return { result: { value: null } }; },
            async detach() { notFoundCalls.push('detach'); }
        }
    });
    const nfRes = await hNotFound.sendMessage({ action: 'trustedClick', tabId: 2, selector: '#missing' });
    assert.equal(nfRes.success, false);
    assert.match(nfRes.error, /Element not found/);
    assert.deepEqual(notFoundCalls, ['attach', 'detach']);

    // Does not throw when chrome.debugger is missing (matches manifest.json)
    const hNoDebugger = createBackgroundHarness({ includeDebugger: false });
    const ndRes = await hNoDebugger.sendMessage({ action: 'trustedClick', tabId: 1, selector: '#btn' });
    assert.deepEqual(ndRes, { success: false, error: 'Debugger API not available' });
});

test('generateContent supports preferredProvider (including openrouter), URL-encodes Gemini params, and guards malformed responses', async () => {
    const fetchCalls = [];
    const fetchImpl = async (url, init) => {
        fetchCalls.push({ url, init });
        if (url.includes('openrouter.ai')) {
            return {
                ok: true,
                async json() {
                    return { choices: [{ message: { content: 'from-openrouter' } }] };
                }
            };
        }
        if (url.includes('generativelanguage.googleapis.com')) {
            return {
                ok: true,
                async json() {
                    return { candidates: [{ content: { parts: [{ text: 'from-gemini' }] } }] };
                }
            };
        }
        // OpenAI returns empty object (missing choices)
        return {
            ok: true,
            async json() {
                return {};
            }
        };
    };

    const h = createBackgroundHarness({
        syncData: {
            settings: { tier3Enabled: true, preferredProvider: 'openrouter' },
            apiKeys: {
                openrouter: '  sk-or-test  ',
                openai: '  sk-openai-test  ',
                gemini: 'AIza&evil=1'
            }
        },
        fetchImpl
    });

    // OpenRouter selected via settings.preferredProvider (matches options.js)
    const orRes = await h.sendMessage({ action: 'generateContent', prompt: 'Hello' });
    assert.deepEqual(orRes, { content: 'from-openrouter' });
    assert.equal(fetchCalls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(fetchCalls[0].init.headers.Authorization, 'Bearer sk-or-test');
    assert.equal(fetchCalls[0].init.headers['HTTP-Referer'], 'chrome-extension://test-id/');

    // Gemini URL-encodes model and apiKey
    await h.sendMessage({ action: 'saveSettings', settings: { preferredProvider: 'gemini' } });
    const gemRes = await h.sendMessage({
        action: 'generateContent',
        prompt: 'Hi',
        options: { model: 'gemini/1.5 flash' }
    });
    assert.deepEqual(gemRes, { content: 'from-gemini' });
    assert.equal(
        fetchCalls[1].url,
        'https://generativelanguage.googleapis.com/v1beta/models/gemini%2F1.5%20flash:generateContent?key=AIza%26evil%3D1'
    );

    // OpenAI handles missing choices gracefully without TypeError
    await h.sendMessage({ action: 'saveSettings', settings: { preferredProvider: 'openai' } });
    const oaiRes = await h.sendMessage({ action: 'generateContent', prompt: 'Test' });
    assert.deepEqual(oaiRes, { content: '' });

    // Prototype key rejected
    await h.sendMessage({ action: 'saveSettings', settings: { preferredProvider: 'toString' } });
    const protoRes = await h.sendMessage({ action: 'generateContent', prompt: 'Test' });
    assert.match(protoRes.error, /Unsupported LLM provider/);

    // Missing jobInfo handled cleanly
    await h.sendMessage({ action: 'saveSettings', settings: { preferredProvider: 'openrouter' } });
    const clRes = await h.sendMessage({ action: 'generateCoverLetter', jobInfo: null });
    assert.deepEqual(clRes, { content: 'from-openrouter' });
    const whyRes = await h.sendMessage({ action: 'generateWhyWorkHere', jobInfo: undefined });
    assert.deepEqual(whyRes, { content: 'from-openrouter' });

    // Disabled tier3 rejects calls
    await h.sendMessage({ action: 'saveSettings', settings: { tier3Enabled: false } });
    const disabledRes = await h.sendMessage({ action: 'generateContent', prompt: 'Nope' });
    assert.match(disabledRes.error, /disabled/i);
});

test('updateStatistics, message handler, and context menu guard invalid inputs', async () => {
    const h = createBackgroundHarness({
        syncData: {
            statistics: { totalFieldsFilled: 'bad', totalApplications: null, lastFillDate: null }
        }
    });

    await h.sendMessage({ action: 'updateStatistics', filled: NaN, total: 5 });
    let stats = await h.sendMessage({ action: 'getStatistics' });
    assert.equal(stats.totalFieldsFilled, 0);
    assert.equal(stats.totalApplications, 1);

    await h.sendMessage({ action: 'updateStatistics', filled: '3', total: 5 });
    stats = await h.sendMessage({ action: 'getStatistics' });
    assert.equal(stats.totalFieldsFilled, 0);
    assert.equal(stats.totalApplications, 2);

    await h.sendMessage({ action: 'updateStatistics', filled: 4, total: 5 });
    stats = await h.sendMessage({ action: 'getStatistics' });
    assert.equal(stats.totalFieldsFilled, 4);
    assert.equal(stats.totalApplications, 3);

    // Invalid message requests return error instead of throwing
    assert.deepEqual(await h.sendMessage(null), { error: 'Invalid request' });
    assert.deepEqual(await h.sendMessage({}), { error: 'Invalid request' });
    assert.deepEqual(await h.sendMessage({ action: 'nope' }), { error: 'Unknown action: nope' });

    // Context menu guards missing tab/tab.id
    assert.equal(h.contextMenuListeners.length, 1);
    h.contextMenuListeners[0]({ menuItemId: 'autofill-page' }, null);
    h.contextMenuListeners[0]({ menuItemId: 'autofill-page' }, {});
    h.contextMenuListeners[0]({ menuItemId: 'autofill-page' }, { id: 42 });
    assert.deepEqual(h.sentTabMessages(), [{ tabId: 42, msg: { action: 'autofill' } }]);
});
