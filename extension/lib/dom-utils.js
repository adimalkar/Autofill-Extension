/**
 * DOM Utilities for Resume Autofill Pro
 * 
 * Handles Shadow DOM traversal, element detection, and DOM manipulation
 * that standard methods fail to handle on modern ATS platforms.
 */

/**
 * Escape an identifier for use in CSS selectors (e.g. React :r0: IDs)
 *
 * @param {string} value - Raw identifier
 * @returns {string} Escaped CSS identifier
 */
function cssEscape(value) {
    const str = String(value);
    if (typeof globalThis.CSS?.escape === 'function') {
        return globalThis.CSS.escape(str);
    }

    let result = '';
    for (let i = 0; i < str.length; i++) {
        const codeUnit = str.charCodeAt(i);
        if (codeUnit === 0x0000) {
            result += '\uFFFD';
        } else if (
            (codeUnit >= 0x0001 && codeUnit <= 0x001f) ||
            codeUnit === 0x007f ||
            (i === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
            (i === 1 && codeUnit >= 0x0030 && codeUnit <= 0x0039 && str.charCodeAt(0) === 0x002d)
        ) {
            result += `\\${codeUnit.toString(16)} `;
        } else if (i === 0 && str.length === 1 && codeUnit === 0x002d) {
            result += `\\${str[i]}`;
        } else if (
            codeUnit >= 0x0080 ||
            codeUnit === 0x002d ||
            codeUnit === 0x005f ||
            (codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
            (codeUnit >= 0x0041 && codeUnit <= 0x005a) ||
            (codeUnit >= 0x0061 && codeUnit <= 0x007a)
        ) {
            result += str[i];
        } else {
            result += `\\${str[i]}`;
        }
    }
    return result;
}

/**
 * Escape a value for safe interpolation inside double-quoted CSS attribute selectors
 *
 * @param {string} value - Attribute value
 * @returns {string} Escaped value
 */
function escapeAttrValue(value) {
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/[\n\r\f]/g, ' ');
}

/**
 * Extract readable text from a wrapping label without including child form control text
 *
 * @param {Element} labelElement - Label element
 * @param {Element} excludedField - Field to exclude
 * @returns {string} Trimmed label text
 */
function extractLabelText(labelElement, excludedField) {
    if (!labelElement) return '';

    if (labelElement.childNodes && typeof labelElement.childNodes[Symbol.iterator] === 'function') {
        const parts = [];
        const collect = (node) => {
            if (!node || node === excludedField) return;
            if (node.nodeType === 3) {
                parts.push(node.textContent || '');
                return;
            }
            const tag = node.tagName?.toUpperCase();
            if (tag && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(tag)) {
                return;
            }
            if (node.childNodes && typeof node.childNodes[Symbol.iterator] === 'function') {
                for (const child of node.childNodes) {
                    collect(child);
                }
            } else if (node.textContent) {
                parts.push(node.textContent);
            }
        };
        collect(labelElement);
        return parts.join('').replace(/\s+/g, ' ').trim();
    }

    return (labelElement.textContent || '').trim();
}

/**
 * Recursively query all elements matching a selector, including inside Shadow DOM
 * This is critical for LinkedIn, SmartRecruiters, and other Shadow DOM-heavy sites.
 * 
 * @param {Element|Document|ShadowRoot} root - Root element to search from
 * @param {string} selector - CSS selector to match
 * @returns {Element[]} Array of matching elements
 */
export function deepQuerySelectorAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function' || !selector) {
        return [];
    }

    const results = [];
    
    // Get direct matches from this root
    try {
        const directMatches = root.querySelectorAll(selector);
        results.push(...directMatches);
    } catch (e) {
        // Invalid selector or root, skip
    }
    
    // Traverse all elements looking for shadow roots
    try {
        const allElements = root.querySelectorAll('*');
        for (const element of allElements) {
            // Check for open shadow root
            if (element.shadowRoot) {
                const shadowMatches = deepQuerySelectorAll(element.shadowRoot, selector);
                results.push(...shadowMatches);
            }
        }
    } catch (e) {
        // Ignore traversal errors on non-standard roots
    }
    
    return results;
}

/**
 * Get a single element matching selector, searching through Shadow DOM
 * 
 * @param {Element|Document|ShadowRoot} root - Root element to search from
 * @param {string} selector - CSS selector to match
 * @returns {Element|null} First matching element or null
 */
export function deepQuerySelector(root, selector) {
    if (!root || typeof root.querySelector !== 'function' || !selector) {
        return null;
    }

    // Try direct match first (most common case)
    try {
        const direct = root.querySelector(selector);
        if (direct) return direct;
    } catch (e) {
        // Invalid selector, continue to shadow search
    }
    
    // Search through shadow roots
    if (typeof root.querySelectorAll === 'function') {
        try {
            const allElements = root.querySelectorAll('*');
            for (const element of allElements) {
                if (element.shadowRoot) {
                    const shadowMatch = deepQuerySelector(element.shadowRoot, selector);
                    if (shadowMatch) return shadowMatch;
                }
            }
        } catch (e) {
            // Ignore traversal errors
        }
    }
    
    return null;
}

/**
 * Get ALL form fields on the page, including inside Shadow DOM and iframes
 * This is the primary method for discovering fillable fields.
 * 
 * @param {Element|Document} root - Root to search from (default: document)
 * @returns {Element[]} Array of input, textarea, and select elements
 */
export function getAllFormFields(root = typeof document !== 'undefined' ? document : null) {
    if (!root) return [];

    const selector = 'input, textarea, select';
    const fields = deepQuerySelectorAll(root, selector);
    const seen = new Set();
    
    // Filter out hidden, disabled, and non-fillable fields
    return fields.filter(field => {
        if (!field || seen.has(field)) return false;
        seen.add(field);

        const fieldType = typeof field.type === 'string' ? field.type.toLowerCase() : '';
        const tagName = field.tagName?.toUpperCase() || '';

        // Skip hidden inputs (except those that might be React-controlled)
        if (fieldType === 'hidden') return false;
        
        // Skip submit/button/reset inputs
        if (['submit', 'button', 'reset', 'image'].includes(fieldType)) return false;
        
        // Skip disabled fields
        if (field.disabled) return false;
        
        // Skip readonly fields (unless they're dropdowns which might be custom)
        if (field.readOnly && tagName !== 'SELECT') return false;
        
        // Check visibility
        if (!isElementVisible(field)) return false;
        
        return true;
    });
}

/**
 * Check if an element is visible on the page
 * Accounts for various ways elements can be hidden.
 * 
 * @param {Element} element - Element to check
 * @returns {boolean} True if element is visible
 */
export function isElementVisible(element) {
    if (!element || element.isConnected === false) return false;
    
    // Check if element has display:none, visibility:hidden, or opacity:0
    const view = element.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (view && typeof view.getComputedStyle === 'function') {
        const style = view.getComputedStyle(element);
        if (style) {
            if (style.display === 'none') return false;
            if (style.visibility === 'hidden') return false;
            if (style.opacity === '0') return false;
        }
    }
    
    // Check if element has zero dimensions
    if (typeof element.getBoundingClientRect === 'function') {
        const rect = element.getBoundingClientRect();
        if (rect && rect.width === 0 && rect.height === 0) return false;
    }
    
    return true;
}

/**
 * Look up an element by ID within a shadow root, document, or nested open shadow roots
 *
 * @param {string} id - Element ID
 * @param {Node|null} rootNode - Field root node (document or shadow root)
 * @param {Document|null} doc - Owner document
 * @returns {Element|null} Found element or null
 */
function findElementById(id, rootNode, doc) {
    if (!id) return null;

    if (rootNode && typeof rootNode.getElementById === 'function') {
        const match = rootNode.getElementById(id);
        if (match) return match;
    }
    if (rootNode && typeof rootNode.querySelector === 'function') {
        try {
            const match = rootNode.querySelector(`#${cssEscape(id)}`);
            if (match) return match;
        } catch (e) { /* ignore invalid selector */ }
    }
    if (doc && typeof doc.getElementById === 'function') {
        const match = doc.getElementById(id);
        if (match) return match;
    }
    if (doc) {
        return deepQuerySelector(doc, `#${cssEscape(id)}`);
    }
    return null;
}

/**
 * Find the label associated with a form field
 * Checks multiple association methods: for attribute, wrapping label, aria-label, etc.
 * 
 * @param {Element} field - Form field element
 * @returns {string} Label text or empty string
 */
export function getFieldLabel(field) {
    if (!field) return '';

    const labels = [];
    const seen = new Set();
    const addLabel = (text) => {
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            labels.push(trimmed);
        }
    };

    const doc = field.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const rootNode = typeof field.getRootNode === 'function' ? field.getRootNode() : null;
    
    // 1. Check for label with 'for' attribute matching field's ID
    if (field.id) {
        const forSelector = `label[for="${escapeAttrValue(field.id)}"]`;
        let forLabel = null;

        if (rootNode && typeof rootNode.querySelector === 'function') {
            try {
                forLabel = rootNode.querySelector(forSelector);
            } catch (e) { /* ignore */ }
        }
        if (!forLabel && doc && rootNode !== doc && typeof doc.querySelector === 'function') {
            try {
                forLabel = doc.querySelector(forSelector);
            } catch (e) { /* ignore */ }
        }
        if (forLabel) {
            addLabel(extractLabelText(forLabel, field));
        }
        
        // Also check in open shadow roots
        if (doc) {
            const shadowLabel = deepQuerySelector(doc, forSelector);
            if (shadowLabel && shadowLabel !== forLabel) {
                addLabel(extractLabelText(shadowLabel, field));
            }
        }
    }
    
    // 2. Check for wrapping label element
    let parent = field.parentElement;
    while (parent && parent !== doc?.body && parent !== doc?.documentElement) {
        if (parent.tagName?.toUpperCase() === 'LABEL') {
            addLabel(extractLabelText(parent, field));
            break;
        }
        parent = parent.parentElement;
    }
    
    // 3. Check aria-label attribute
    const ariaLabel = typeof field.getAttribute === 'function' ? field.getAttribute('aria-label') : null;
    if (ariaLabel) addLabel(ariaLabel);
    
    // 4. Check aria-labelledby (supports space-separated list of IDs per ARIA spec)
    const ariaLabelledBy = typeof field.getAttribute === 'function' ? field.getAttribute('aria-labelledby') : null;
    if (ariaLabelledBy) {
        const ids = ariaLabelledBy.trim().split(/\s+/).filter(Boolean);
        const labelledTexts = [];
        for (const id of ids) {
            const labelElement = findElementById(id, rootNode, doc);
            const text = labelElement?.textContent?.trim();
            if (text) labelledTexts.push(text);
        }
        if (labelledTexts.length > 0) {
            addLabel(labelledTexts.join(' '));
        }
    }
    
    // 5. Check placeholder as fallback
    if (field.placeholder) {
        addLabel(field.placeholder);
    }
    
    // 6. Check title attribute
    if (field.title) {
        addLabel(field.title);
    }
    
    // 7. Look for nearby text (sibling or parent's previous sibling)
    const nearbyText = findNearbyLabelText(field);
    if (nearbyText) {
        addLabel(nearbyText);
    }
    
    // Return all found labels joined, prioritizing the first ones
    return labels.join(' | ');
}

/**
 * Find text near a field that might be its label
 * Useful when labels aren't properly associated.
 * 
 * @param {Element} field - Form field element
 * @returns {string|null} Nearby text or null
 */
function findNearbyLabelText(field) {
    if (!field) return null;

    // Check previous sibling
    const sibling = field.previousElementSibling;
    if (sibling) {
        // Skip non-text elements
        const tag = sibling.tagName?.toUpperCase();
        if (['SPAN', 'DIV', 'P', 'LABEL', 'STRONG', 'B'].includes(tag)) {
            const text = sibling.textContent?.trim();
            if (text && text.length < 100) return text;
        }
    }
    
    // Check parent's children for a label-like element before this field
    const parent = field.parentElement;
    if (parent && parent.children) {
        const children = Array.from(parent.children);
        const fieldIndex = children.indexOf(field);
        
        // Look at elements before this field
        for (let i = fieldIndex - 1; i >= 0 && i >= fieldIndex - 3; i--) {
            const child = children[i];
            const tag = child?.tagName?.toUpperCase();
            if (['SPAN', 'DIV', 'P', 'LABEL', 'STRONG', 'B'].includes(tag)) {
                const text = child.textContent?.trim();
                if (text && text.length < 100 && !text.includes('\n')) {
                    return text;
                }
            }
        }
    }
    
    return null;
}

/**
 * Get all identifying information about a field for matching
 * Returns a normalized string containing all identifiers.
 * 
 * @param {Element} field - Form field element
 * @returns {object} Field context object
 */
export function getFieldContext(field) {
    if (!field) {
        return {
            id: '',
            name: '',
            type: '',
            placeholder: '',
            label: '',
            ariaLabel: '',
            autocomplete: '',
            dataAttributes: {},
            className: '',
            automationId: '',
            searchString: ''
        };
    }

    const getAttr = (name) => (typeof field.getAttribute === 'function' ? field.getAttribute(name) || '' : '');

    const context = {
        id: field.id || '',
        name: field.name || '',
        type: field.type || field.tagName?.toLowerCase() || '',
        placeholder: field.placeholder || '',
        label: getFieldLabel(field),
        ariaLabel: getAttr('aria-label'),
        autocomplete: getAttr('autocomplete'),
        dataAttributes: getDataAttributes(field),
        className: field.className || '',
        // Workday-specific
        automationId: getAttr('data-automation-id'),
        // Combined string for fuzzy matching
        searchString: ''
    };
    context.searchString = buildSearchString(context);
    return context;
}

/**
 * Get all data-* attributes from an element
 * Useful for Workday and other sites that use data attributes.
 * 
 * @param {Element} element - Element to get data attributes from
 * @returns {object} Object of data attribute key-value pairs
 */
export function getDataAttributes(element) {
    const dataAttrs = {};
    if (!element || !element.attributes) {
        return dataAttrs;
    }

    for (const attr of element.attributes) {
        if (attr?.name?.startsWith('data-')) {
            dataAttrs[attr.name] = attr.value;
        }
    }
    return dataAttrs;
}

/**
 * Build a searchable string from field context
 * Used for fuzzy matching.
 * 
 * @param {object} context - Field context from getFieldContext
 * @returns {string} Lowercase searchable string
 */
export function buildSearchString(context) {
    if (!context || typeof context !== 'object') {
        return '';
    }

    const parts = [
        context.id,
        context.name,
        context.placeholder,
        context.label,
        context.ariaLabel,
        context.autocomplete,
        context.automationId,
        // Include data attribute values
        ...Object.values(context.dataAttributes || {})
    ];
    
    return parts
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .replace(/[_-]/g, ' '); // Normalize separators
}

/**
 * Wait for an element to appear in the DOM
 * Uses MutationObserver for efficiency.
 * 
 * @param {string} selector - CSS selector to wait for
 * @param {number} timeout - Max time to wait in ms (default: 10000)
 * @param {Element} root - Root to search in (default: document)
 * @returns {Promise<Element>} Resolves with element or rejects on timeout
 */
export function waitForElement(selector, timeout = 10000, root = typeof document !== 'undefined' ? document : null) {
    return new Promise((resolve, reject) => {
        if (!root) {
            reject(new Error(`No root available while waiting for element: ${selector}`));
            return;
        }

        // Check if element already exists
        const existing = deepQuerySelector(root, selector);
        if (existing) {
            resolve(existing);
            return;
        }

        const doc = typeof document !== 'undefined' ? document : null;
        const observeTarget = root === doc ? (doc.body || doc.documentElement) : root;
        if (!observeTarget || typeof MutationObserver !== 'function') {
            reject(new Error(`Cannot observe DOM while waiting for element: ${selector}`));
            return;
        }

        let settled = false;
        let timeoutId = null;

        const observer = new MutationObserver((mutations, obs) => {
            if (settled) return;
            const element = deepQuerySelector(root, selector);
            if (element) {
                settled = true;
                clearTimeout(timeoutId);
                obs.disconnect();
                resolve(element);
            }
        });
        
        observer.observe(observeTarget, {
            childList: true,
            subtree: true
        });
        
        // Timeout
        timeoutId = setTimeout(() => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            reject(new Error(`Timeout waiting for element: ${selector}`));
        }, timeout);
    });
}

/**
 * Wait for the page to be "stable" (no DOM changes for a period)
 * Useful for waiting for React/SPA hydration to complete.
 * 
 * @param {number} stableTime - Time with no changes to consider stable (default: 500ms)
 * @param {number} maxWait - Maximum time to wait (default: 5000ms)
 * @returns {Promise<void>} Resolves when page is stable
 */
export function waitForPageStable(stableTime = 500, maxWait = 5000) {
    return new Promise((resolve) => {
        const doc = typeof document !== 'undefined' ? document : null;
        const observeTarget = doc?.body || doc?.documentElement;
        if (!observeTarget || typeof MutationObserver !== 'function') {
            resolve();
            return;
        }

        const startTime = Date.now();
        let lastChange = startTime;
        let settled = false;
        let checkInterval = null;
        let timeoutId = null;

        const finish = (observer) => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            clearInterval(checkInterval);
            clearTimeout(timeoutId);
            resolve();
        };
        
        const observer = new MutationObserver(() => {
            lastChange = Date.now();
        });
        
        observer.observe(observeTarget, {
            childList: true,
            subtree: true,
            attributes: true
        });
        
        checkInterval = setInterval(() => {
            const now = Date.now();
            const timeSinceChange = now - lastChange;
            const totalTime = now - startTime;
            
            if (timeSinceChange >= stableTime || totalTime >= maxWait) {
                finish(observer);
            }
        }, Math.min(100, Math.max(10, Math.floor(stableTime / 2))));
        
        // Safety timeout
        timeoutId = setTimeout(() => {
            finish(observer);
        }, maxWait);
    });
}

/**
 * Detect if we're inside an iframe
 * 
 * @returns {boolean} True if in iframe
 */
export function isInIframe() {
    try {
        return window.self !== window.top;
    } catch (e) {
        // Cross-origin iframe will throw, which means we're in an iframe
        return true;
    }
}

/**
 * Check whether hostname matches a target domain at domain label boundaries
 *
 * @param {string} hostname - Lowercase hostname
 * @param {string} domain - Target root domain
 * @returns {boolean}
 */
function matchesDomain(hostname, domain) {
    return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Get the current page's job site type
 * 
 * @param {string} [hostnameOverride] - Optional hostname for testing
 * @returns {string|null} Site identifier or null if unknown
 */
export function detectJobSite(hostnameOverride) {
    const rawHost = hostnameOverride ?? (typeof window !== 'undefined' ? window.location?.hostname : '');
    const hostname = typeof rawHost === 'string' ? rawHost.toLowerCase().trim() : '';
    if (!hostname) return null;
    
    if (matchesDomain(hostname, 'workday.com') || matchesDomain(hostname, 'myworkdayjobs.com')) {
        return 'workday';
    }
    if (matchesDomain(hostname, 'greenhouse.io')) {
        return 'greenhouse';
    }
    if (matchesDomain(hostname, 'lever.co')) {
        return 'lever';
    }
    if (matchesDomain(hostname, 'linkedin.com')) {
        return 'linkedin';
    }
    if (matchesDomain(hostname, 'indeed.com')) {
        return 'indeed';
    }
    if (matchesDomain(hostname, 'icims.com')) {
        return 'icims';
    }
    if (matchesDomain(hostname, 'smartrecruiters.com')) {
        return 'smartrecruiters';
    }
    if (matchesDomain(hostname, 'taleo.net')) {
        return 'taleo';
    }
    if (matchesDomain(hostname, 'brassring.com')) {
        return 'brassring';
    }
    if (matchesDomain(hostname, 'jobvite.com')) {
        return 'jobvite';
    }
    if (matchesDomain(hostname, 'ashbyhq.com')) {
        return 'ashby';
    }
    
    return null;
}

/**
 * Scroll an element into view with smooth animation
 * 
 * @param {Element} element - Element to scroll to
 */
export function scrollIntoViewIfNeeded(element) {
    const rect = element.getBoundingClientRect();
    const isInViewport = (
        rect.top >= 0 &&
        rect.bottom <= window.innerHeight
    );
    
    if (!isInViewport) {
        element.scrollIntoView({
            behavior: 'smooth',
            block: 'center'
        });
    }
}
