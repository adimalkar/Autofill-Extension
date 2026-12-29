/**
 * Content Script for Resume Autofill Pro
 * 
 * This is the main orchestration script that runs on every page.
 * It coordinates between:
 * - DOM utilities (Shadow DOM traversal)
 * - React bridge (framework state sync)
 * - Human emulator (anti-bot evasion)
 * - State machine (multi-step form handling)
 * - Background worker (API calls, storage)
 */

// Since we can't use ES modules in content scripts directly,
// we'll use a bundled approach or inline the essential functionality

(function() {
    'use strict';
    
    // ========================================
    // CONFIGURATION
    // ========================================
    
    const CONFIG = {
        // Whether to use human-like typing (slower but stealthier)
        useHumanEmulation: true,
        
        // Delay before starting autofill (ms) - lets page fully load
        initialDelay: 500,
        
        // Delay to avoid Chrome autofill race condition
        chromeAutofillDelay: 500,
        
        // Visual feedback colors
        colors: {
            filled: '#e0f2fe',      // Light blue for filled fields
            filledBorder: '#3b82f6', // Blue border
            pending: '#fef3c7',      // Light yellow for pending
            pendingBorder: '#f59e0b', // Orange border
            error: '#fee2e2',        // Light red for errors
            errorBorder: '#ef4444',  // Red border
            aiGenerated: '#f3e8ff',  // Light purple for AI content
            aiGeneratedBorder: '#a855f7' // Purple border
        },
        
        // Debug mode
        debug: true
    };
    
    // ========================================
    // LOGGING
    // ========================================
    
    function log(...args) {
        if (CONFIG.debug) {
            console.log('[AutofillPro]', ...args);
        }
    }
    
    function warn(...args) {
        console.warn('[AutofillPro]', ...args);
    }
    
    function error(...args) {
        console.error('[AutofillPro]', ...args);
    }
    
    // ========================================
    // DOM UTILITIES (Inline for content script)
    // ========================================
    
    function escapeAttrValue(value) {
        return String(value)
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/[\n\r\f]/g, ' ');
    }

    function cssEscapeIdent(value) {
        const str = String(value);
        if (typeof globalThis.CSS?.escape === 'function') {
            return globalThis.CSS.escape(str);
        }
        return str.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
    }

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
     */
    function deepQuerySelectorAll(root, selector) {
        if (!root || typeof root.querySelectorAll !== 'function' || !selector) {
            return [];
        }

        const results = [];
        
        try {
            const directMatches = root.querySelectorAll(selector);
            results.push(...directMatches);
        } catch (e) { /* ignore */ }
        
        try {
            const allElements = root.querySelectorAll('*');
            for (const element of allElements) {
                if (element.shadowRoot) {
                    const shadowMatches = deepQuerySelectorAll(element.shadowRoot, selector);
                    results.push(...shadowMatches);
                }
            }
        } catch (e) { /* ignore */ }
        
        return results;
    }

    function deepQuerySelector(root, selector) {
        if (!root || typeof root.querySelector !== 'function' || !selector) {
            return null;
        }

        try {
            const direct = root.querySelector(selector);
            if (direct) return direct;
        } catch (e) { /* ignore */ }

        if (typeof root.querySelectorAll === 'function') {
            try {
                const allElements = root.querySelectorAll('*');
                for (const element of allElements) {
                    if (element.shadowRoot) {
                        const match = deepQuerySelector(element.shadowRoot, selector);
                        if (match) return match;
                    }
                }
            } catch (e) { /* ignore */ }
        }

        return null;
    }
    
    /**
     * Get ALL form fields on the page, including inside Shadow DOM
     */
    function getAllFormFields(root = document) {
        const selector = 'input, textarea, select';
        const fields = deepQuerySelectorAll(root, selector);
        const seen = new Set();
        
        return fields.filter(field => {
            if (!field || seen.has(field)) return false;
            seen.add(field);

            const fieldType = typeof field.type === 'string' ? field.type.toLowerCase() : '';
            const tagName = field.tagName?.toUpperCase() || '';

            if (fieldType === 'hidden') return false;
            if (['submit', 'button', 'reset', 'image'].includes(fieldType)) return false;
            if (field.disabled) return false;
            if (field.readOnly && tagName !== 'SELECT') return false;
            if (!isElementVisible(field)) return false;
            return true;
        });
    }
    
    /**
     * Check if an element is visible
     */
    function isElementVisible(element) {
        if (!element || element.isConnected === false) return false;
        
        const view = element.ownerDocument?.defaultView || window;
        const style = view.getComputedStyle(element);
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden') return false;
        if (style.opacity === '0') return false;
        
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
        
        return true;
    }
    
    /**
     * Get field label and context for matching
     */
    function getFieldContext(field) {
        const context = {
            id: field.id || '',
            name: field.name || '',
            type: field.type || field.tagName.toLowerCase(),
            placeholder: field.placeholder || '',
            ariaLabel: field.getAttribute('aria-label') || '',
            autocomplete: field.getAttribute('autocomplete') || '',
            automationId: field.getAttribute('data-automation-id') || '',
            label: ''
        };

        const labels = [];
        const seenLabels = new Set();
        const addLabel = (text) => {
            const trimmed = typeof text === 'string' ? text.trim() : '';
            if (trimmed && !seenLabels.has(trimmed)) {
                seenLabels.add(trimmed);
                labels.push(trimmed);
            }
        };

        const doc = field.ownerDocument || document;
        const rootNode = typeof field.getRootNode === 'function' ? field.getRootNode() : null;
        
        // Find associated label (supporting Shadow DOM and special-char IDs)
        if (field.id) {
            const forSelector = `label[for="${escapeAttrValue(field.id)}"]`;
            let label = null;
            if (rootNode && typeof rootNode.querySelector === 'function') {
                try {
                    label = rootNode.querySelector(forSelector);
                } catch (e) { /* ignore */ }
            }
            if (!label && rootNode !== doc) {
                try {
                    label = doc.querySelector(forSelector);
                } catch (e) { /* ignore */ }
            }
            if (!label) {
                label = deepQuerySelector(doc, forSelector);
            }
            if (label) addLabel(extractLabelText(label, field));
        }
        
        // Check parent label
        let parent = field.parentElement;
        while (parent && parent !== doc.body) {
            if (parent.tagName?.toUpperCase() === 'LABEL') {
                addLabel(extractLabelText(parent, field));
                break;
            }
            parent = parent.parentElement;
        }
        
        // Check aria-labelledby (supports multiple space-separated IDs)
        const labelledBy = field.getAttribute('aria-labelledby');
        if (labelledBy) {
            const ids = labelledBy.trim().split(/\s+/).filter(Boolean);
            const parts = [];
            for (const id of ids) {
                let labelEl = null;
                if (rootNode && typeof rootNode.getElementById === 'function') {
                    labelEl = rootNode.getElementById(id);
                }
                if (!labelEl && rootNode && typeof rootNode.querySelector === 'function') {
                    try {
                        labelEl = rootNode.querySelector(`#${cssEscapeIdent(id)}`);
                    } catch (e) { /* ignore */ }
                }
                if (!labelEl) {
                    labelEl = doc.getElementById(id) || deepQuerySelector(doc, `#${cssEscapeIdent(id)}`);
                }
                const text = labelEl?.textContent?.trim();
                if (text) parts.push(text);
            }
            if (parts.length > 0) addLabel(parts.join(' '));
        }

        context.label = labels.join(' | ');
        
        // Build search string
        context.searchString = [
            context.id,
            context.name,
            context.placeholder,
            context.label,
            context.ariaLabel,
            context.autocomplete,
            context.automationId
        ].filter(Boolean).join(' ').toLowerCase().replace(/[_-]/g, ' ');
        
        return context;
    }

    function matchesDomain(hostname, domain) {
        return hostname === domain || hostname.endsWith(`.${domain}`);
    }
    
    /**
     * Detect which job site we're on
     */
    function detectJobSite() {
        const hostname = window.location.hostname.toLowerCase();
        
        if (matchesDomain(hostname, 'workday.com') || matchesDomain(hostname, 'myworkdayjobs.com')) return 'workday';
        if (matchesDomain(hostname, 'greenhouse.io')) return 'greenhouse';
        if (matchesDomain(hostname, 'lever.co')) return 'lever';
        if (matchesDomain(hostname, 'linkedin.com')) return 'linkedin';
        if (matchesDomain(hostname, 'indeed.com')) return 'indeed';
        if (matchesDomain(hostname, 'icims.com')) return 'icims';
        if (matchesDomain(hostname, 'smartrecruiters.com')) return 'smartrecruiters';
        if (matchesDomain(hostname, 'taleo.net')) return 'taleo';
        if (matchesDomain(hostname, 'brassring.com')) return 'brassring';
        if (matchesDomain(hostname, 'jobvite.com')) return 'jobvite';
        if (matchesDomain(hostname, 'ashbyhq.com')) return 'ashby';
        
        return null;
    }
    
    /**
     * Check if we're in an iframe
     */
    function isInIframe() {
        try {
            return window.self !== window.top;
        } catch (e) {
            return true;
        }
    }
    
    // ========================================
    // REACT BRIDGE (Inline for content script)
    // ========================================
    
    /**
     * Set input value with React compatibility
     */
    function setReactInputValue(input, value, options = {}) {
        const {
            dispatchChange = true,
            dispatchBlur = true
        } = options;
        const view = input.ownerDocument?.defaultView || window;
        const EventCtor = view?.Event || Event;
        const tagName = input.tagName?.toUpperCase();
        const inputType = typeof input.type === 'string' ? input.type.toLowerCase() : '';

        if (inputType === 'checkbox' || inputType === 'radio') {
            const previousChecked = Boolean(input.checked);
            const nextChecked = value === true ||
                String(value).toLowerCase() === 'true' ||
                String(value) === '1' ||
                String(value).toLowerCase() === 'yes';
            const nativeCheckedSetter = Object.getOwnPropertyDescriptor(
                view?.HTMLInputElement?.prototype || {},
                'checked'
            )?.set;

            if (nativeCheckedSetter) {
                nativeCheckedSetter.call(input, nextChecked);
            } else {
                input.checked = nextChecked;
            }

            if (input._valueTracker && typeof input._valueTracker.setValue === 'function') {
                input._valueTracker.setValue(
                    previousChecked !== nextChecked ? String(previousChecked) : String(!nextChecked)
                );
            }

            input.dispatchEvent(new EventCtor('input', { bubbles: true }));
            if (dispatchChange) {
                input.dispatchEvent(new EventCtor('change', { bubbles: true }));
            }
            if (dispatchBlur) {
                input.dispatchEvent(new EventCtor('blur', { bubbles: true }));
            }
            return;
        }

        const previousValue = input.value !== undefined && input.value !== null ? String(input.value) : '';
        const nativeSetter = Object.getOwnPropertyDescriptor(
            (tagName === 'TEXTAREA'
                ? view?.HTMLTextAreaElement?.prototype
                : view?.HTMLInputElement?.prototype) || {},
            'value'
        )?.set;
        
        if (nativeSetter) {
            nativeSetter.call(input, value);
        } else {
            input.value = value;
        }
        
        // Reset React tracker BEFORE dispatching events so React detects the value delta
        if (input._valueTracker && typeof input._valueTracker.setValue === 'function') {
            const currentValue = input.value !== undefined && input.value !== null ? String(input.value) : '';
            input._valueTracker.setValue(
                previousValue !== currentValue ? previousValue : (currentValue === '' ? ' ' : '')
            );
        }
        
        // Dispatch events
        input.dispatchEvent(new EventCtor('input', { bubbles: true }));
        if (dispatchChange) {
            input.dispatchEvent(new EventCtor('change', { bubbles: true }));
        }
        if (dispatchBlur) {
            input.dispatchEvent(new EventCtor('blur', { bubbles: true }));
        }
    }
    
    /**
     * Set select value with fuzzy matching
     */
    function setSelectValue(select, targetValue) {
        if (!select || targetValue === undefined || targetValue === null) {
            return false;
        }

        const options = Array.from(select.options || []);
        const targetStr = String(targetValue);
        const normalized = targetStr.toLowerCase().trim();
        
        // Try exact match first
        let match = options.find(o => String(o.value ?? '') === targetStr || String(o.text ?? '') === targetStr);
        
        // Try case-insensitive exact match
        if (!match) {
            match = options.find(o => 
                String(o.value ?? '').toLowerCase() === normalized || 
                String(o.text ?? '').toLowerCase().trim() === normalized
            );
        }
        
        // Try partial match (skip empty placeholder options)
        if (!match && normalized) {
            match = options.find(o => {
                const optText = String(o.text ?? '').toLowerCase().trim();
                if (!optText || String(o.value ?? '').trim() === '') return false;
                return optText.includes(normalized) || normalized.includes(optText);
            });
        }
        
        if (match) {
            const previousValue = select.value !== undefined && select.value !== null ? String(select.value) : '';
            const view = select.ownerDocument?.defaultView || window;
            const EventCtor = view?.Event || Event;
            const nativeSetter = Object.getOwnPropertyDescriptor(
                view?.HTMLSelectElement?.prototype || {},
                'value'
            )?.set;
            
            if (nativeSetter) {
                nativeSetter.call(select, match.value);
            } else {
                select.value = match.value;
            }
            match.selected = true;

            if (select._valueTracker && typeof select._valueTracker.setValue === 'function') {
                const currentValue = select.value !== undefined && select.value !== null ? String(select.value) : '';
                select._valueTracker.setValue(
                    previousValue !== currentValue ? previousValue : (currentValue === '' ? ' ' : '')
                );
            }
            
            select.dispatchEvent(new EventCtor('change', { bubbles: true }));
            return true;
        }
        
        return false;
    }
    
    // ========================================
    // HUMAN EMULATION (Simplified inline version)
    // ========================================
    
    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    
    function randomDelay(min, max) {
        const delay = min + Math.random() * (max - min);
        return new Promise(resolve => setTimeout(resolve, delay));
    }
    
    /**
     * Type text with human-like delays
     */
    async function humanType(input, text) {
        const str = String(text);
        const view = input.ownerDocument?.defaultView || window;
        const EventCtor = view?.Event || Event;

        if (typeof input.focus === 'function') {
            input.focus();
        }
        await randomDelay(100, 200);
        
        // Clear existing value
        if (input.value) {
            if (typeof input.select === 'function') {
                try {
                    input.select();
                } catch (e) { /* ignore non-selectable input types */ }
            }
            await sleep(50);
            setReactInputValue(input, '', { dispatchChange: false, dispatchBlur: false });
            await sleep(50);
        }
        
        // Type each character without prematurely blurring mid-input
        for (const char of str) {
            const current = input.value !== undefined && input.value !== null ? String(input.value) : '';
            setReactInputValue(input, current + char, { dispatchChange: false, dispatchBlur: false });
            await randomDelay(50, 150);
        }
        
        input.dispatchEvent(new EventCtor('change', { bubbles: true }));
        input.dispatchEvent(new EventCtor('blur', { bubbles: true }));
    }
    
    // ========================================
    // FIELD MATCHING (Tier 1 - Regex/Fuzzy)
    // ========================================
    
    /**
     * Field patterns for matching
     * Maps regex patterns to user profile field names
     */
    const FIELD_PATTERNS = {
        // Personal Info
        firstName: /\bfirst\s*name\b|\bfname\b|\bgiven\s*name\b|\bfirst$/i,
        lastName: /\blast\s*name\b|\blname\b|\bsurname\b|\bfamily\s*name\b|\blast$/i,
        middleName: /\bmiddle\s*name\b|\bmname\b/i,
        preferredName: /preferred\s*name|nickname/i,
        fullName: /\bfull\s*name\b|\byour\s*name\b|^name$/i,
        
        // Contact
        email: /email|e-mail/i,
        phone: /phone|mobile|tel|cell/i,
        countryCode: /country\s*code|dial\s*code/i,
        
        // Location
        currentCity: /city|town/i,
        currentState: /state|province|region/i,
        zipCode: /zip|postal\s*code|postcode/i,
        country: /country(?!\s*code)/i,
        address: /address|street/i,
        
        // Professional Links
        linkedinUrl: /linkedin/i,
        githubUrl: /github/i,
        portfolioWebsite: /portfolio|website|personal\s*site|url/i,
        
        // Education
        schoolName: /school|university|college|institution/i,
        degreeType: /degree|education\s*level/i,
        major: /major|field\s*of\s*study|concentration/i,
        gpa: /gpa|grade\s*point/i,
        graduationDate: /graduation|grad\s*date|completion/i,
        
        // Work Experience
        currentEmployer: /current\s*employer|company|organization/i,
        currentJobTitle: /job\s*title|position|role|title/i,
        startDate: /start\s*date|from\s*date|begin/i,
        endDate: /end\s*date|to\s*date/i,
        
        // Skills
        skills: /skills|expertise|competencies/i,
        certifications: /certification|certificate|credential/i,
        
        // Legal/Compliance
        workAuthorization: /work\s*auth|authorized\s*to\s*work|legally\s*authorized|eligibility/i,
        sponsorship: /sponsor|visa\s*sponsor/i,
        
        // Demographics (EEO)
        race: /race/i,
        ethnicity: /ethnic/i,
        gender: /gender|sex/i,
        veteranStatus: /veteran/i,
        disabilityStatus: /disab/i,
        
        // Application Preferences
        desiredSalary: /salary|compensation|pay/i,
        noticePeriod: /notice\s*period|availability|start\s*date/i,
        relocationPreference: /relocation|relocate|willing\s*to\s*move/i,
        howDidYouHear: /how\s*did\s*you\s*(hear|find|learn)/i,
        
        // Long-form
        coverLetter: /cover\s*letter|letter\s*of\s*interest/i,
        whyWorkHere: /why\s*(do\s*you\s*)?(want|interested)|why\s*this\s*(company|role|position)/i,
        additionalInfo: /additional\s*info|anything\s*else|other\s*info/i
    };
    
    /**
     * Match a field to a user profile property
     * Returns { fieldType, confidence } or null
     */
    function matchField(context) {
        const searchStr = context.searchString;
        
        for (const [fieldType, pattern] of Object.entries(FIELD_PATTERNS)) {
            if (pattern.test(searchStr)) {
                // Calculate confidence based on match specificity
                const confidence = calculateMatchConfidence(searchStr, pattern, fieldType, context);
                return { fieldType, confidence };
            }
        }
        
        return null;
    }
    
    /**
     * Calculate match confidence score (0-1)
     */
    function calculateMatchConfidence(searchStr, pattern, fieldType, context = null) {
        // Base confidence
        let confidence = 0.7;
        
        // Higher confidence for ID/name attribute matches
        if (pattern.test(searchStr.split(' ')[0])) {
            confidence += 0.2;
        }
        
        // Higher confidence for autocomplete attribute
        if (context?.autocomplete) {
            confidence += 0.1;
        }
        
        return Math.min(confidence, 1.0);
    }
    
    // ========================================
    // VISUAL FEEDBACK
    // ========================================
    
    /**
     * Highlight a field to show it was filled
     */
    function highlightField(field, type = 'filled') {
        const colors = CONFIG.colors;
        
        let bgColor, borderColor;
        switch (type) {
            case 'filled':
                bgColor = colors.filled;
                borderColor = colors.filledBorder;
                break;
            case 'pending':
                bgColor = colors.pending;
                borderColor = colors.pendingBorder;
                break;
            case 'error':
                bgColor = colors.error;
                borderColor = colors.errorBorder;
                break;
            case 'ai':
                bgColor = colors.aiGenerated;
                borderColor = colors.aiGeneratedBorder;
                break;
            default:
                return;
        }
        
        field.style.backgroundColor = bgColor;
        field.style.borderColor = borderColor;
        field.style.borderWidth = '2px';
        field.style.borderStyle = 'solid';
        field.style.transition = 'all 0.3s ease';
    }
    
    /**
     * Show a notification toast
     */
    function showNotification(message, type = 'info') {
        // Remove existing notification
        const existing = document.getElementById('autofill-pro-notification');
        if (existing) existing.remove();
        
        const notification = document.createElement('div');
        notification.id = 'autofill-pro-notification';
        notification.textContent = message;
        
        const colors = {
            info: '#3b82f6',
            success: '#10b981',
            warning: '#f59e0b',
            error: '#ef4444'
        };
        
        Object.assign(notification.style, {
            position: 'fixed',
            top: '20px',
            right: '20px',
            padding: '12px 20px',
            backgroundColor: colors[type] || colors.info,
            color: 'white',
            borderRadius: '8px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
            zIndex: '999999',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            fontSize: '14px',
            fontWeight: '500',
            animation: 'slideIn 0.3s ease'
        });
        
        document.body.appendChild(notification);
        
        // Auto-remove after 3 seconds
        setTimeout(() => {
            notification.style.animation = 'slideOut 0.3s ease';
            setTimeout(() => notification.remove(), 300);
        }, 3000);
    }
    
    // Add animation styles
    if (document.head) {
        const style = document.createElement('style');
        style.textContent = `
        @keyframes slideIn {
            from { transform: translateX(100%); opacity: 0; }
            to { transform: translateX(0); opacity: 1; }
        }
        @keyframes slideOut {
            from { transform: translateX(0); opacity: 1; }
            to { transform: translateX(100%); opacity: 0; }
        }
    `;
        document.head.appendChild(style);
    }
    
    // ========================================
    // MAIN AUTOFILL LOGIC
    // ========================================
    
    /**
     * Resolve a profile value safely, mapping aliases between flat Options keys and pattern keys
     */
    function getProfileValue(profile, fieldType) {
        if (!profile || typeof profile !== 'object') return undefined;
        const own = (key) => (Object.prototype.hasOwnProperty.call(profile, key) ? profile[key] : undefined);

        const direct = own(fieldType);
        if (direct !== undefined && direct !== '') return direct;

        if (fieldType === 'fullName') {
            const first = own('firstName') || '';
            const last = own('lastName') || '';
            const combined = `${first} ${last}`.trim();
            return combined || undefined;
        }
        if (fieldType === 'sponsorship') return own('sponsorshipRequired');
        if (fieldType === 'coverLetter') return own('coverLetterTemplate');
        if (fieldType === 'startDate') return own('jobStartDate');
        if (fieldType === 'endDate') return own('jobEndDate');
        if (fieldType === 'address') return own('streetAddress');

        return direct;
    }

    /**
     * Get user profile data from storage
     */
    async function getUserProfile() {
        return new Promise((resolve) => {
            chrome.storage.sync.get(['userProfile'], (result) => {
                resolve(result?.userProfile || {});
            });
        });
    }
    
    /**
     * Fill a single field
     */
    async function fillField(field, value, useHumanEmulation = false) {
        if (!field || value === undefined || value === null || value === '') return false;

        const tagName = field.tagName?.toUpperCase();
        const inputType = typeof field.type === 'string' ? field.type.toLowerCase() : '';
        if (tagName === 'INPUT' && inputType === 'file') {
            warn('File inputs cannot be auto-filled');
            return false;
        }
        
        try {
            // Wait for Chrome autofill race condition
            await sleep(CONFIG.chromeAutofillDelay);
            
            // Scroll into view if needed
            const rect = field.getBoundingClientRect();
            if (rect.top < 0 || rect.bottom > window.innerHeight) {
                field.scrollIntoView({ behavior: 'smooth', block: 'center' });
                await sleep(300);
            }
            
            // Fill based on field type
            if (tagName === 'SELECT') {
                const success = setSelectValue(field, value);
                if (success) highlightField(field, 'filled');
                return success;
            } else if (inputType === 'checkbox' || inputType === 'radio') {
                setReactInputValue(field, value);
                highlightField(field, 'filled');
                return true;
            } else if (useHumanEmulation && CONFIG.useHumanEmulation) {
                await humanType(field, value);
                highlightField(field, 'filled');
                return true;
            } else {
                setReactInputValue(field, value);
                highlightField(field, 'filled');
                return true;
            }
        } catch (err) {
            error('Failed to fill field:', err);
            highlightField(field, 'error');
            return false;
        }
    }
    
    /**
     * Main autofill function
     */
    async function autofillPage(options = {}) {
        const {
            useHumanEmulation = false,
            fieldsToFill = null // null = all fields
        } = options;
        
        log('Starting autofill...');
        const startTime = Date.now();
        
        // Get user profile
        const profile = await getUserProfile();
        if (!profile || Object.keys(profile).length === 0) {
            showNotification('No profile data found. Please set up your profile first.', 'warning');
            return { success: false, filled: 0, total: 0 };
        }
        
        // Detect site for potential site-specific handling
        const site = detectJobSite();
        log('Detected site:', site || 'generic');
        
        // Wait for page to stabilize (especially for SPAs)
        await sleep(CONFIG.initialDelay);
        
        // Get all form fields
        const fields = getAllFormFields();
        log(`Found ${fields.length} fillable fields`);
        
        if (fields.length === 0) {
            showNotification('No fillable fields found on this page.', 'info');
            return { success: false, filled: 0, total: 0 };
        }
        
        // Match and fill fields
        let filledCount = 0;
        let skippedCount = 0;
        
        for (const field of fields) {
            // Skip if already has a value (don't overwrite)
            if (field.value && field.value.trim()) {
                skippedCount++;
                continue;
            }
            
            // Get field context
            const context = getFieldContext(field);
            
            // Match field to profile property
            const match = matchField(context);
            
            if (match && match.confidence > 0.5) {
                const { fieldType } = match;
                const value = getProfileValue(profile, fieldType);
                
                if (value !== undefined && value !== null && value !== '') {
                    log(`Filling ${fieldType} (confidence: ${match.confidence.toFixed(2)})`);
                    const success = await fillField(field, value, useHumanEmulation);
                    if (success) filledCount++;
                } else {
                    log(`No value for ${fieldType}`);
                    highlightField(field, 'pending');
                }
            }
            
            // Small delay between fields for human-like behavior
            if (useHumanEmulation) {
                await randomDelay(200, 400);
            }
        }
        
        const duration = Date.now() - startTime;
        log(`Autofill complete: ${filledCount}/${fields.length} fields filled in ${duration}ms`);
        
        // Show result notification
        if (filledCount > 0) {
            showNotification(`Filled ${filledCount} fields successfully!`, 'success');
        } else {
            showNotification('No matching fields found to fill.', 'info');
        }
        
        return {
            success: filledCount > 0,
            filled: filledCount,
            total: fields.length,
            skipped: skippedCount,
            duration
        };
    }
    
    // ========================================
    // MESSAGE HANDLING
    // ========================================
    
    /**
     * Listen for messages from popup/background
     */
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (!request || typeof request !== 'object' || typeof request.action !== 'string') {
            sendResponse({ error: 'Invalid request' });
            return false;
        }

        log('Received message:', request.action);
        
        switch (request.action) {
            case 'autofill':
                autofillPage(request.options || {})
                    .then(result => sendResponse(result))
                    .catch(err => {
                        error('Autofill error:', err);
                        sendResponse({ success: false, error: err.message });
                    });
                return true; // Keep channel open for async response
            
            case 'getFields':
                const fields = getAllFormFields();
                const fieldData = fields.map(f => ({
                    tagName: f.tagName,
                    type: f.type,
                    id: f.id,
                    name: f.name,
                    ...getFieldContext(f)
                }));
                sendResponse({ fields: fieldData });
                break;
            
            case 'ping':
                sendResponse({ status: 'ok', site: detectJobSite(), inIframe: isInIframe() });
                break;
            
            default:
                sendResponse({ error: 'Unknown action' });
        }
    });
    
    // ========================================
    // INITIALIZATION
    // ========================================
    
    /**
     * Initialize content script
     */
    function init() {
        log('Content script loaded');
        log('Site:', detectJobSite() || 'generic');
        log('In iframe:', isInIframe());
        
        // Don't auto-fill, wait for user action via popup
        // But we can set up observers for dynamic content if needed
    }
    
    // Run initialization when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
    
})();
