import test from 'node:test';
import assert from 'node:assert/strict';

import {
    deepQuerySelectorAll,
    deepQuerySelector,
    getAllFormFields,
    isElementVisible,
    getFieldLabel,
    getFieldContext,
    getDataAttributes,
    buildSearchString,
    waitForElement,
    waitForPageStable,
    detectJobSite
} from '../extension/lib/dom-utils.js';

/**
 * Minimal simulated DOM/ShadowDOM harness that enforces real querySelector syntax rules
 * for unescaped special characters (like React `:r0:` IDs or quotes).
 */
function createMockDomEnv({ innerHeight = 800 } = {}) {
    function parseSimpleSelector(selector) {
        if (typeof selector !== 'string' || !selector.trim()) {
            throw new Error(`Invalid selector: ${selector}`);
        }
        const trimmed = selector.trim();

        // Check label[for="..."]
        const forMatch = trimmed.match(/^label\[for="((?:[^"\\]|\\.)*)"\]$/);
        if (forMatch) {
            const unescaped = forMatch[1].replace(/\\(.)/g, '$1');
            return (el) => el.tagName === 'LABEL' && el.getAttribute('for') === unescaped;
        }

        // Check #id (reject unescaped CSS special characters like :, ., [, ], spaces)
        if (trimmed.startsWith('#')) {
            const rawIdent = trimmed.slice(1);
            // Reject unescaped colons, brackets, dots, spaces, quotes
            for (let i = 0; i < rawIdent.length; i++) {
                const ch = rawIdent[i];
                if (ch === '\\') {
                    i++;
                    continue;
                }
                if (/[:.\[\]\s"']/.test(ch)) {
                    throw new SyntaxError(`'${selector}' is not a valid selector.`);
                }
            }
            const unescaped = rawIdent.replace(/\\(.)/g, '$1');
            return (el) => el.id === unescaped;
        }

        // Reject unescaped quotes inside attribute selectors
        if (trimmed.includes('label[for="') && !forMatch) {
            throw new SyntaxError(`'${selector}' is not a valid selector.`);
        }

        if (trimmed === '*') {
            return () => true;
        }

        const tags = trimmed.split(',').map((s) => s.trim().toUpperCase());
        if (tags.every((t) => /^[A-Z0-9_-]+$/.test(t))) {
            return (el) => tags.includes(el.tagName);
        }

        throw new SyntaxError(`Unsupported or invalid selector: ${selector}`);
    }

    function collectDescendants(root) {
        const all = [];
        const visit = (node) => {
            for (const child of node.children || []) {
                all.push(child);
                visit(child);
            }
        };
        visit(root);
        return all;
    }

    function createTreeMethods(root) {
        return {
            querySelectorAll(selector) {
                const matcher = parseSimpleSelector(selector);
                return collectDescendants(root).filter(matcher);
            },
            querySelector(selector) {
                const matcher = parseSimpleSelector(selector);
                return collectDescendants(root).find(matcher) || null;
            },
            getElementById(id) {
                return collectDescendants(root).find((el) => el.id === id) || null;
            }
        };
    }

    const view = {
        innerHeight,
        getComputedStyle(el) {
            return {
                display: el._style.display ?? 'block',
                visibility: el._style.visibility ?? 'visible',
                opacity: el._style.opacity ?? '1'
            };
        }
    };

    const doc = {
        body: null,
        documentElement: null,
        defaultView: view,
        children: []
    };
    Object.assign(doc, createTreeMethods(doc));

    function makeNode({
        tagName = 'DIV',
        id = '',
        name = '',
        type = '',
        value = '',
        placeholder = '',
        title = '',
        disabled = false,
        readOnly = false,
        isConnected = true,
        attrs = {},
        style = {},
        rect = { top: 100, bottom: 140, width: 200, height: 40 },
        textContent = ''
    } = {}) {
        const attrMap = new Map(Object.entries(attrs));
        if (id) attrMap.set('id', id);

        const el = {
            tagName: tagName.toUpperCase(),
            id,
            name,
            type,
            value,
            placeholder,
            title,
            disabled,
            readOnly,
            isConnected,
            className: '',
            ownerDocument: doc,
            parentElement: null,
            children: [],
            childNodes: [],
            shadowRoot: null,
            _style: style,
            _rect: rect,
            _textContent: textContent,
            get attributes() {
                return Array.from(attrMap.entries()).map(([k, v]) => ({ name: k, value: v }));
            },
            get previousElementSibling() {
                if (!this.parentElement) return null;
                const idx = this.parentElement.children.indexOf(this);
                return idx > 0 ? this.parentElement.children[idx - 1] : null;
            },
            get textContent() {
                if (this.childNodes.length === 0) return this._textContent;
                return this.childNodes.map((n) => n.textContent || '').join('');
            },
            set textContent(val) {
                this._textContent = val;
            },
            getAttribute(key) {
                return attrMap.has(key) ? attrMap.get(key) : null;
            },
            setAttribute(key, val) {
                attrMap.set(key, String(val));
                if (key === 'id') this.id = String(val);
            },
            getBoundingClientRect() {
                return this._rect;
            },
            getRootNode() {
                let curr = this;
                while (curr.parentElement) {
                    curr = curr.parentElement;
                }
                return curr._shadowHostRoot || doc;
            },
            appendChild(child) {
                if (child.nodeType === 3) {
                    this.childNodes.push(child);
                    return child;
                }
                child.parentElement = this;
                this.children.push(child);
                this.childNodes.push(child);
                return child;
            },
            attachShadow() {
                const shadow = {
                    host: this,
                    children: [],
                    appendChild(child) {
                        child.parentElement = null;
                        child._shadowHostRoot = shadow;
                        const markRoot = (node) => {
                            node._shadowHostRoot = shadow;
                            for (const c of node.children || []) markRoot(c);
                        };
                        markRoot(child);
                        this.children.push(child);
                        return child;
                    }
                };
                Object.assign(shadow, createTreeMethods(shadow));
                this.shadowRoot = shadow;
                return shadow;
            }
        };
        return el;
    }

    function makeText(text) {
        return { nodeType: 3, textContent: text };
    }

    const body = makeNode({ tagName: 'BODY' });
    doc.body = body;
    doc.documentElement = body;
    doc.children.push(body);

    return { doc, body, view, makeNode, makeText };
}

test('deepQuerySelectorAll and deepQuerySelector traverse nested shadow roots and guard invalid inputs', () => {
    const { doc, body, makeNode } = createMockDomEnv();

    const outerHost = makeNode({ tagName: 'DIV' });
    body.appendChild(outerHost);
    const outerShadow = outerHost.attachShadow();

    const innerHost = makeNode({ tagName: 'DIV' });
    outerShadow.appendChild(innerHost);
    const innerShadow = innerHost.attachShadow();

    const input = makeNode({ tagName: 'INPUT', id: 'nested-email', type: 'email' });
    innerShadow.appendChild(input);

    assert.deepEqual(deepQuerySelectorAll(doc, 'input'), [input]);
    assert.equal(deepQuerySelector(doc, '#nested-email'), input);
    assert.equal(deepQuerySelector(doc, '#[invalid'), null);
    assert.deepEqual(deepQuerySelectorAll(null, 'input'), []);
    assert.equal(deepQuerySelector(null, 'input'), null);
});

test('getAllFormFields and isElementVisible discover off-viewport fields on long forms while filtering hidden/disabled controls', () => {
    const { doc, body, makeNode } = createMockDomEnv({ innerHeight: 800 });

    const visibleBelowFold = makeNode({
        tagName: 'INPUT',
        id: 'eeo-field',
        type: 'text',
        rect: { top: 4500, bottom: 4540, width: 200, height: 40 }
    });
    const hiddenInput = makeNode({ tagName: 'INPUT', type: 'hidden' });
    const submitBtn = makeNode({ tagName: 'INPUT', type: 'submit' });
    const disabledInput = makeNode({ tagName: 'INPUT', type: 'text', disabled: true });
    const readonlyInput = makeNode({ tagName: 'INPUT', type: 'text', readOnly: true });
    const readonlySelect = makeNode({ tagName: 'SELECT', readOnly: true });
    const displayNone = makeNode({ tagName: 'INPUT', type: 'text', style: { display: 'none' } });
    const zeroSize = makeNode({
        tagName: 'INPUT',
        type: 'text',
        rect: { top: 10, bottom: 10, width: 0, height: 0 }
    });
    const disconnected = makeNode({ tagName: 'INPUT', type: 'text', isConnected: false });

    for (const el of [
        visibleBelowFold,
        hiddenInput,
        submitBtn,
        disabledInput,
        readonlyInput,
        readonlySelect,
        displayNone,
        zeroSize,
        disconnected
    ]) {
        body.appendChild(el);
    }

    const fields = getAllFormFields(doc);
    assert.deepEqual(fields, [visibleBelowFold, readonlySelect]);
    assert.equal(isElementVisible(null), false);
    assert.equal(isElementVisible(disconnected), false);
    assert.equal(isElementVisible(visibleBelowFold), true);
});

test('getFieldLabel handles React :r0: IDs, quotes, Shadow DOM labels, wrapping labels without value corruption, and multi-ID aria-labelledby', () => {
    const { doc, body, makeNode, makeText } = createMockDomEnv();

    // 1. React useId() colon ID + space-separated aria-labelledby
    const headerGroup = makeNode({ tagName: 'HEADER' });
    const sectionLbl = makeNode({ tagName: 'SPAN', id: 'section:lbl' });
    sectionLbl.appendChild(makeText('Contact'));
    const fieldLbl = makeNode({ tagName: 'SPAN', id: 'field:lbl' });
    fieldLbl.appendChild(makeText('Work Email'));
    headerGroup.appendChild(sectionLbl);
    headerGroup.appendChild(fieldLbl);

    const reactInput = makeNode({
        tagName: 'INPUT',
        id: ':r0:',
        type: 'text',
        attrs: { 'aria-labelledby': 'section:lbl field:lbl' }
    });
    const reactForLabel = makeNode({
        tagName: 'LABEL',
        attrs: { for: ':r0:' }
    });
    reactForLabel.appendChild(makeText('Email Address'));

    body.appendChild(headerGroup);
    body.appendChild(reactForLabel);
    body.appendChild(reactInput);

    const reactLabel = getFieldLabel(reactInput);
    assert.equal(reactLabel, 'Email Address | Contact Work Email');

    // 1b. Sibling nearby label text fallback
    const nearbyWrapper = makeNode({ tagName: 'DIV' });
    const nearbySpan = makeNode({ tagName: 'SPAN' });
    nearbySpan.appendChild(makeText('Preferred Name'));
    const nearbyInput = makeNode({ tagName: 'INPUT' });
    nearbyWrapper.appendChild(nearbySpan);
    nearbyWrapper.appendChild(nearbyInput);
    body.appendChild(nearbyWrapper);
    assert.equal(getFieldLabel(nearbyInput), 'Preferred Name');

    // 2. ID containing double quotes does not throw SyntaxError
    const quotedGroup = makeNode({ tagName: 'DIV' });
    const quotedInput = makeNode({ tagName: 'INPUT', id: 'user"name[0]', placeholder: 'Full Name' });
    quotedGroup.appendChild(quotedInput);
    body.appendChild(quotedGroup);
    assert.equal(getFieldLabel(quotedInput), 'Full Name');

    // 3. Wrapping <label> does not strip substrings matching field.value and skips <select> options
    const wrappingLabel = makeNode({ tagName: 'LABEL' });
    wrappingLabel.appendChild(makeText('First Name '));
    const firstNameInput = makeNode({ tagName: 'INPUT', value: 'Name' });
    wrappingLabel.appendChild(firstNameInput);
    body.appendChild(wrappingLabel);
    assert.equal(getFieldLabel(firstNameInput), 'First Name');

    const selectLabel = makeNode({ tagName: 'LABEL' });
    selectLabel.appendChild(makeText('Country '));
    const selectEl = makeNode({ tagName: 'SELECT' });
    const opt1 = makeNode({ tagName: 'OPTION' });
    opt1.appendChild(makeText('United States'));
    selectEl.appendChild(opt1);
    selectLabel.appendChild(selectEl);
    body.appendChild(selectLabel);
    assert.equal(getFieldLabel(selectEl), 'Country');

    // 4. Shadow DOM <label for="..."> resolution
    const shadowHost = makeNode({ tagName: 'DIV' });
    body.appendChild(shadowHost);
    const shadow = shadowHost.attachShadow();
    const shadowLabel = makeNode({ tagName: 'LABEL', attrs: { for: 'shadow.phone' } });
    shadowLabel.appendChild(makeText('Phone Number'));
    const shadowInput = makeNode({ tagName: 'INPUT', id: 'shadow.phone', type: 'tel' });
    shadow.appendChild(shadowLabel);
    shadow.appendChild(shadowInput);

    assert.equal(getFieldLabel(shadowInput), 'Phone Number');

    // 5. getFieldContext populates searchString and handles null guards
    const ctx = getFieldContext(shadowInput);
    assert.equal(ctx.label, 'Phone Number');
    assert.match(ctx.searchString, /shadow\.phone/);
    assert.match(ctx.searchString, /phone number/);
    assert.equal(getFieldLabel(null), '');
    assert.deepEqual(getDataAttributes(null), {});
    assert.equal(buildSearchString(null), '');
    assert.equal(getFieldContext(null).searchString, '');
});

test('detectJobSite matches domain boundaries and rejects spoofed substring hostnames', () => {
    assert.equal(detectJobSite('acme.wd5.myworkdayjobs.com'), 'workday');
    assert.equal(detectJobSite('workday.com'), 'workday');
    assert.equal(detectJobSite('boards.greenhouse.io'), 'greenhouse');
    assert.equal(detectJobSite('jobs.lever.co'), 'lever');
    assert.equal(detectJobSite('jobs.ashbyhq.com'), 'ashby');
    assert.equal(detectJobSite('careers.smartrecruiters.com'), 'smartrecruiters');

    // Spoofed/non-matching hostnames must return null
    assert.equal(detectJobSite('notworkday.com'), null);
    assert.equal(detectJobSite('lever.co.attacker.com'), null);
    assert.equal(detectJobSite('evil-greenhouse.io'), null);
    assert.equal(detectJobSite(''), null);
    assert.equal(detectJobSite(null), null);
});

test('waitForElement and waitForPageStable respect timeouts and clean up timers', async () => {
    const originalDocument = globalThis.document;
    const originalMutationObserver = globalThis.MutationObserver;

    try {
        const { doc, body, makeNode } = createMockDomEnv();
        globalThis.document = doc;

        const observers = [];
        globalThis.MutationObserver = class MockMutationObserver {
            constructor(cb) {
                this.cb = cb;
                this.disconnected = false;
                observers.push(this);
            }
            observe() {}
            disconnect() {
                this.disconnected = true;
            }
            trigger() {
                this.cb([], this);
            }
        };

        // waitForElement resolves when DOM mutates and element appears
        const waitPromise = waitForElement('#late-field', 2000, doc);
        const lateField = makeNode({ tagName: 'INPUT', id: 'late-field' });
        body.appendChild(lateField);
        observers[observers.length - 1].trigger();
        const found = await waitPromise;
        assert.equal(found, lateField);
        assert.equal(observers[observers.length - 1].disconnected, true);

        // waitForElement rejects when element never appears
        await assert.rejects(() => waitForElement('#missing-field', 30, doc), /Timeout waiting for element/);

        // waitForPageStable respects maxWait even when mutations keep firing continuously
        const stableStart = Date.now();
        const stablePromise = waitForPageStable(80, 120);
        const stableObserver = observers[observers.length - 1];
        const spammer = setInterval(() => stableObserver.trigger(), 20);
        await stablePromise;
        clearInterval(spammer);
        const elapsed = Date.now() - stableStart;
        assert.ok(elapsed >= 100 && elapsed < 1000, `Expected maxWait ~120ms, got ${elapsed}ms`);
        assert.equal(stableObserver.disconnected, true);
    } finally {
        globalThis.document = originalDocument;
        globalThis.MutationObserver = originalMutationObserver;
    }
});
