import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OPTIONS_JS_PATH = path.resolve(__dirname, '../extension/options.js');
const OPTIONS_JS_SOURCE = fs.readFileSync(OPTIONS_JS_PATH, 'utf8');

function createOptionsHarness({ parseResult = null } = {}) {
    function makeEl(tagName = 'DIV', attrs = {}) {
        const classes = new Set();
        const listeners = new Map();
        const children = [];
        let innerHTMLValue = '';

        const el = {
            tagName: tagName.toUpperCase(),
            id: attrs.id || '',
            type: attrs.type || '',
            value: attrs.value || '',
            checked: false,
            textContent: '',
            dataset: { ...(attrs.dataset || {}) },
            style: {},
            options: attrs.options || [],
            children,
            classList: {
                add: (...names) => names.forEach((n) => classes.add(n)),
                remove: (...names) => names.forEach((n) => classes.delete(n)),
                contains: (name) => classes.has(name)
            },
            get className() {
                return Array.from(classes).join(' ');
            },
            set className(val) {
                classes.clear();
                for (const c of String(val).split(/\s+/).filter(Boolean)) classes.add(c);
            },
            get innerHTML() {
                return innerHTMLValue;
            },
            set innerHTML(val) {
                // Fail loudly if untrusted HTML attribute breakout is ever written
                innerHTMLValue = String(val);
                if (val === '') children.length = 0;
            },
            appendChild(child) {
                children.push(child);
                return child;
            },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            async dispatch(type, evt = {}) {
                for (const fn of listeners.get(type) || []) {
                    await fn({ target: el, preventDefault() {}, ...evt });
                }
            },
            click() {
                return el.dispatch('click');
            }
        };
        return el;
    }

    const elementsById = new Map();
    const ids = [
        'saveBtn', 'cancelBtn', 'exportBtn', 'resetBtn', 'importFile',
        'tier3Enabled', 'apiKeySection', 'preferredProvider',
        'openrouterKey', 'openaiKey', 'geminiKey', 'message',
        'resumeDropZone', 'resumeFileInput', 'parsingResultsModal',
        'closeModal', 'discardParsed', 'applyParsed',
        'parsingProgress', 'progressBar', 'progressText',
        'parsedFileName', 'parsedFileMeta',
        'statFieldsFound', 'statHighConfidence', 'statNeedsReview',
        'parsingRecommendation', 'parsedFieldsList',
        'firstName', 'lastName', 'currentJobTitle'
    ];
    for (const id of ids) {
        elementsById.set(id, makeEl('INPUT', { id }));
    }
    elementsById.get('degreeType') || elementsById.set('degreeType', makeEl('SELECT', {
        id: 'degreeType',
        options: [
            { value: '', text: 'Select...' },
            { value: 'Bachelor of Science', text: 'Bachelor of Science (BS/BSc)' },
            { value: 'Master of Science', text: 'Master of Science (MS/MSc)' }
        ]
    }));

    const personalTab = makeEl('BUTTON', { dataset: { tab: 'personal' } });
    const savedMessages = [];
    const docListeners = new Map();

    const document = {
        getElementById: (id) => elementsById.get(id) || null,
        createElement: (tag) => makeEl(tag),
        querySelector: (sel) => {
            if (sel === '.tab[data-tab="personal"]') return personalTab;
            return null;
        },
        querySelectorAll: (sel) => {
            if (sel === '#parsedFieldsList input[data-field]') {
                const container = elementsById.get('parsedFieldsList');
                const inputs = [];
                for (const row of container.children) {
                    const valueDiv = row.children[1];
                    if (valueDiv?.children[0]) inputs.push(valueDiv.children[0]);
                }
                return inputs;
            }
            return [];
        },
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        }
    };

    const chrome = {
        storage: {
            sync: { async clear() {} },
            local: { async clear() {} }
        },
        runtime: {
            async sendMessage(msg) {
                savedMessages.push(msg);
                if (msg.action === 'getProfile') return {};
                if (msg.action === 'getSettings') return {};
                if (msg.action === 'getApiKeys') return {};
                return { success: true };
            }
        }
    };

    const context = {
        document,
        chrome,
        window: { close() {} },
        location: { reload() {} },
        confirm: () => true,
        setTimeout: () => 0,
        console: {
            log() {},
            warn() {},
            error() {}
        },
        JSON,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Set,
        Math,
        Date,
        Error
    };

    // Inject mock parser module cleanly without requiring --experimental-vm-modules
    context.__mockParserCore = {
        parseResume: async () => parseResult
    };
    const runnableSource = OPTIONS_JS_SOURCE.replace(
        "import('./lib/resume-parser/parser-core.js')",
        'Promise.resolve(__mockParserCore)'
    );
    vm.runInNewContext(runnableSource, context, { filename: 'options.js' });

    return {
        elementsById,
        savedMessages,
        async init() {
            for (const fn of docListeners.get('DOMContentLoaded') || []) {
                await fn();
            }
        }
    };
}

test('options.js renders parsed fields safely via DOM nodes without XSS or quote truncation', async () => {
    const xssValue = 'Senior "Rockstar" Engineer" onfocus="alert(1)';
    const xssLabel = '<img src=x onerror=alert(1)>';
    const h = createOptionsHarness({
        parseResult: {
            success: true,
            fileInfo: { name: 'resume.txt', format: 'txt', size: 100 },
            summary: { fieldsFound: 2, highConfidence: 1, needsReview: 1 },
            tiersUsed: ['tier1'],
            scores: {
                currentJobTitle: { confidence: 'high" onclick="evil()' }
            },
            data: {
                currentJobTitle: xssValue,
                [xssLabel]: 'safe value'
            }
        }
    });
    await h.init();

    const fileInput = h.elementsById.get('resumeFileInput');
    await fileInput.dispatch('change', { target: { files: [{ name: 'resume.txt' }], value: 'resume.txt' } });

    const container = h.elementsById.get('parsedFieldsList');
    assert.equal(container.children.length, 2);

    const jobRow = container.children[0];
    assert.equal(jobRow.innerHTML, '', 'addFieldRow must build DOM nodes instead of interpolating innerHTML');
    const jobInput = jobRow.children[1].children[0];
    assert.equal(jobInput.value, xssValue);
    assert.equal(jobInput.dataset.field, 'currentJobTitle');

    const badge = jobRow.children[2].children[0];
    assert.equal(badge.className, 'confidence-badge confidence-highonclickevil');
});

test('options.js applyParsedData ignores empty placeholder options for degreeType', async () => {
    const h = createOptionsHarness({
        parseResult: {
            success: true,
            summary: { fieldsFound: 2, highConfidence: 1, needsReview: 1 },
            scores: null,
            data: {
                firstName: 'Ada',
                degreeType: 'Juris Doctor'
            }
        }
    });
    await h.init();

    await h.elementsById.get('resumeFileInput').dispatch('change', {
        target: { files: [{ name: 'resume.txt' }], value: 'resume.txt' }
    });
    await h.elementsById.get('applyParsed').click();

    assert.equal(h.elementsById.get('firstName').value, 'Ada');
    assert.equal(h.elementsById.get('degreeType').value, '');
    assert.match(h.elementsById.get('message').textContent, /Applied 1 fields/);
});

test('options.js importProfile rejects null, primitive, and empty JSON backups', async () => {
    const h = createOptionsHarness();
    await h.init();

    const beforeCount = h.savedMessages.length;

    for (const payload of ['null', '[]', '{}', '{"profile": "bad"}']) {
        await h.elementsById.get('importFile').dispatch('change', {
            target: {
                files: [{ text: async () => payload }],
                value: 'backup.json'
            }
        });
        assert.equal(h.elementsById.get('message').className, 'message error');
    }

    const saveCalls = h.savedMessages.slice(beforeCount).filter(
        (m) => m.action === 'saveProfile' || m.action === 'saveSettings'
    );
    assert.equal(saveCalls.length, 0);

    // Valid backup imports cleanly
    await h.elementsById.get('importFile').dispatch('change', {
        target: {
            files: [{ text: async () => JSON.stringify({ profile: { firstName: 'Grace' } }) }],
            value: 'backup.json'
        }
    });
    assert.equal(h.elementsById.get('message').className, 'message success');
    assert.ok(h.savedMessages.some((m) => m.action === 'saveProfile' && m.profile.firstName === 'Grace'));
});
