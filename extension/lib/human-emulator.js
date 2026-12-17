/**
 * Human Emulation Module for Resume Autofill Pro
 * 
 * Prevents bot detection by emulating human-like behavior:
 * - Typing with variable delays (50-200ms between keystrokes)
 * - Mouse movement along Bézier curves (not teleportation)
 * - Random micro-delays and variations
 * 
 * This is critical because Simplify/JobRight get shadow-banned
 * for their machine-like instantaneous form filling.
 */

/**
 * Configuration for human emulation
 */
const CONFIG = {
    // Typing delays in milliseconds
    typing: {
        minDelay: 50,      // Minimum delay between keystrokes
        maxDelay: 150,     // Maximum delay between keystrokes
        mistakeChance: 0.02, // 2% chance of making a typo and correcting it
        pauseChance: 0.05,   // 5% chance of a longer pause (thinking)
        pauseMinMs: 200,
        pauseMaxMs: 500
    },
    
    // Mouse movement settings
    mouse: {
        minSteps: 15,      // Minimum steps for mouse movement
        maxSteps: 30,      // Maximum steps for mouse movement
        stepDelayMs: 10,   // Delay between movement steps
        curveVariation: 50 // Pixels of random curve variation
    },
    
    // General delays
    delays: {
        beforeTyping: { min: 100, max: 300 },
        afterTyping: { min: 50, max: 150 },
        beforeClick: { min: 50, max: 200 },
        afterClick: { min: 100, max: 300 },
        betweenFields: { min: 200, max: 500 }
    }
};

/**
 * Sleep for a random duration within a range
 * 
 * @param {number} min - Minimum milliseconds
 * @param {number} max - Maximum milliseconds
 * @returns {Promise<void>}
 */
export function randomDelay(min, max) {
    const delay = min + Math.random() * (max - min);
    return new Promise(resolve => setTimeout(resolve, delay));
}

/**
 * Sleep for a fixed duration
 * 
 * @param {number} ms - Milliseconds to sleep
 * @returns {Promise<void>}
 */
export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getView(element) {
    return element?.ownerDocument?.defaultView || globalThis;
}

function getDocument(element) {
    return element?.ownerDocument || globalThis.document;
}

function getNativePropertySetter(element, propName, defaultTagName = 'INPUT') {
    const view = getView(element);
    const tagName = element?.tagName?.toUpperCase() || defaultTagName;

    let ctorName = 'HTMLInputElement';
    if (tagName === 'TEXTAREA') {
        ctorName = 'HTMLTextAreaElement';
    } else if (tagName === 'SELECT') {
        ctorName = 'HTMLSelectElement';
    }

    const proto = view?.[ctorName]?.prototype;
    return proto ? Object.getOwnPropertyDescriptor(proto, propName)?.set : undefined;
}

function createEvent(element, eventCtorName, type, init = { bubbles: true, cancelable: true }) {
    const view = getView(element);
    const EventCtor = view?.[eventCtorName] || globalThis[eventCtorName] || view?.Event || globalThis.Event;
    return new EventCtor(type, init);
}

function syncReactTracker(element, previousValue) {
    if (element?._valueTracker && typeof element._valueTracker.setValue === 'function') {
        const currentValue = element.value !== undefined && element.value !== null
            ? String(element.value)
            : '';
        element._valueTracker.setValue(
            previousValue !== currentValue ? previousValue : (currentValue === '' ? ' ' : '')
        );
    }
}

function syncReactCheckedTracker(element, previousChecked) {
    if (element?._valueTracker && typeof element._valueTracker.setValue === 'function') {
        element._valueTracker.setValue(String(Boolean(previousChecked)));
    }
}

function setNativeValue(element, value) {
    const previousValue = element.value !== undefined && element.value !== null
        ? String(element.value)
        : '';
    const nativeSetter = getNativePropertySetter(element, 'value');

    if (nativeSetter) {
        nativeSetter.call(element, value);
    } else {
        element.value = value;
    }

    syncReactTracker(element, previousValue);
}

function getSelectionRange(element) {
    const currentValue = element.value !== undefined && element.value !== null
        ? String(element.value)
        : '';
    try {
        const start = element.selectionStart;
        const end = element.selectionEnd;
        if (typeof start === 'number' && typeof end === 'number') {
            return { start, end, supported: true };
        }
    } catch {
        // Input types such as email, number, and date throw InvalidStateError
    }
    return { start: currentValue.length, end: currentValue.length, supported: false };
}

function setSelectionCaret(element, position) {
    try {
        if (typeof element.selectionStart === 'number') {
            element.selectionStart = element.selectionEnd = position;
        }
    } catch {
        // Ignore on input types that do not support selection
    }
}

function getKeyCodeForChar(char) {
    if (char === ' ') return 'Space';
    if (/^[a-zA-Z]$/.test(char)) return `Key${char.toUpperCase()}`;
    if (/^[0-9]$/.test(char)) return `Digit${char}`;
    return '';
}

function findMatchingSelectOption(select, value) {
    const options = Array.from(select.options || []);
    const strValue = String(value);
    const normalized = strValue.toLowerCase().trim();

    let match = options.find(opt => opt.value === strValue || opt.text === strValue);
    if (!match) {
        match = options.find(opt =>
            opt.value.toLowerCase().trim() === normalized ||
            opt.text.toLowerCase().trim() === normalized
        );
    }
    if (!match && normalized) {
        match = options.find(opt => {
            const optText = opt.text.toLowerCase().trim();
            return optText !== '' && (optText.includes(normalized) || normalized.includes(optText));
        });
    }
    return match || null;
}

function setCheckableFieldValue(field, value) {
    const shouldBeChecked = typeof value === 'boolean'
        ? value
        : ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase().trim()) ||
          String(value) === String(field.value);

    const previousChecked = Boolean(field.checked);
    const nativeCheckedSetter = getNativePropertySetter(field, 'checked', 'INPUT');
    if (nativeCheckedSetter) {
        nativeCheckedSetter.call(field, shouldBeChecked);
    } else {
        field.checked = shouldBeChecked;
    }

    syncReactCheckedTracker(field, previousChecked);
    field.dispatchEvent(createEvent(field, 'Event', 'input', { bubbles: true }));
    field.dispatchEvent(createEvent(field, 'Event', 'change', { bubbles: true }));
    return true;
}

/**
 * Type text into an input field with human-like timing
 * Includes variable delays, occasional mistakes, and pauses.
 * 
 * @param {HTMLInputElement|HTMLTextAreaElement} input - Input element
 * @param {string} text - Text to type
 * @param {object} options - Options
 * @returns {Promise<void>}
 */
export async function humanType(input, text, options = {}) {
    if (!input || text === undefined || text === null) return;

    const str = String(text);
    const {
        clearFirst = true,
        triggerFinalEvents = true
    } = options;
    
    // Focus the input first
    if (typeof input.focus === 'function') {
        input.focus();
    }
    await randomDelay(CONFIG.delays.beforeTyping.min, CONFIG.delays.beforeTyping.max);
    
    // Clear existing value if requested
    if (clearFirst && input.value) {
        await selectAllAndDelete(input);
    }
    
    // Type each character
    for (let i = 0; i < str.length; i++) {
        const char = str[i];
        
        // Occasional longer pause (simulating thinking)
        if (Math.random() < CONFIG.typing.pauseChance) {
            await randomDelay(CONFIG.typing.pauseMinMs, CONFIG.typing.pauseMaxMs);
        }
        
        // Simulate occasional typo (and correction)
        if (Math.random() < CONFIG.typing.mistakeChance && i < str.length - 1) {
            await typeCharacter(input, getRandomChar());
            await randomDelay(100, 200);
            await deleteLastCharacter(input);
            await randomDelay(50, 100);
        }
        
        // Type the actual character
        await typeCharacter(input, char);
        
        // Random delay between keystrokes
        await randomDelay(CONFIG.typing.minDelay, CONFIG.typing.maxDelay);
    }
    
    // Trigger final events after typing completes
    if (triggerFinalEvents) {
        await randomDelay(CONFIG.delays.afterTyping.min, CONFIG.delays.afterTyping.max);
        input.dispatchEvent(createEvent(input, 'Event', 'change', { bubbles: true }));
        input.dispatchEvent(createEvent(input, 'Event', 'blur', { bubbles: true }));
    }
}

/**
 * Type a single character with proper keyboard events
 * 
 * @param {HTMLInputElement} input - Input element
 * @param {string} char - Character to type
 */
async function typeCharacter(input, char) {
    const keyCode = char.charCodeAt(0);
    const code = getKeyCodeForChar(char);
    
    // Key down
    input.dispatchEvent(createEvent(input, 'KeyboardEvent', 'keydown', {
        key: char,
        code,
        keyCode: keyCode,
        which: keyCode,
        bubbles: true,
        cancelable: true
    }));
    
    // Key press (deprecated but some sites still use it)
    input.dispatchEvent(createEvent(input, 'KeyboardEvent', 'keypress', {
        key: char,
        code,
        keyCode: keyCode,
        which: keyCode,
        charCode: keyCode,
        bubbles: true,
        cancelable: true
    }));
    
    // Update the value (safely handling selectionStart = 0 and non-selectable types)
    const currentValue = input.value !== undefined && input.value !== null ? String(input.value) : '';
    const { start, end, supported } = getSelectionRange(input);
    const newValue = currentValue.slice(0, start) + char + currentValue.slice(end);
    
    setNativeValue(input, newValue);
    
    // Update cursor position if supported by this input type
    if (supported) {
        setSelectionCaret(input, start + char.length);
    }
    
    // Input event
    input.dispatchEvent(createEvent(input, 'InputEvent', 'input', {
        data: char,
        inputType: 'insertText',
        bubbles: true,
        cancelable: true
    }));
    
    // Key up
    input.dispatchEvent(createEvent(input, 'KeyboardEvent', 'keyup', {
        key: char,
        code,
        keyCode: keyCode,
        which: keyCode,
        bubbles: true,
        cancelable: true
    }));
}

/**
 * Delete the last character (for simulating typo correction)
 * 
 * @param {HTMLInputElement} input - Input element
 */
async function deleteLastCharacter(input) {
    const keyCode = 8; // Backspace
    
    input.dispatchEvent(createEvent(input, 'KeyboardEvent', 'keydown', {
        key: 'Backspace',
        code: 'Backspace',
        keyCode: keyCode,
        which: keyCode,
        bubbles: true
    }));
    
    const currentValue = input.value !== undefined && input.value !== null ? String(input.value) : '';
    const { start, end, supported } = getSelectionRange(input);

    let newValue;
    let nextCaret = start;
    if (supported) {
        if (start !== end) {
            newValue = currentValue.slice(0, start) + currentValue.slice(end);
            nextCaret = start;
        } else if (start > 0) {
            newValue = currentValue.slice(0, start - 1) + currentValue.slice(end);
            nextCaret = start - 1;
        } else {
            newValue = currentValue;
        }
    } else {
        newValue = currentValue.slice(0, -1);
    }

    setNativeValue(input, newValue);
    if (supported) {
        setSelectionCaret(input, nextCaret);
    }
    
    input.dispatchEvent(createEvent(input, 'InputEvent', 'input', {
        inputType: 'deleteContentBackward',
        bubbles: true
    }));
    
    input.dispatchEvent(createEvent(input, 'KeyboardEvent', 'keyup', {
        key: 'Backspace',
        code: 'Backspace',
        keyCode: keyCode,
        which: keyCode,
        bubbles: true
    }));
}

/**
 * Select all text and delete (Ctrl+A, Delete)
 * 
 * @param {HTMLInputElement} input - Input element
 */
async function selectAllAndDelete(input) {
    // Select all
    if (typeof input.select === 'function') {
        try {
            input.select();
        } catch {
            // Ignore on elements that do not support select()
        }
    }
    await randomDelay(50, 100);
    
    // Delete using element-appropriate native setter and reset React tracker
    setNativeValue(input, '');
    
    input.dispatchEvent(createEvent(input, 'InputEvent', 'input', {
        inputType: 'deleteContentBackward',
        bubbles: true
    }));
    
    await randomDelay(30, 80);
}

/**
 * Get a random character for simulating typos
 * 
 * @returns {string} Random character
 */
function getRandomChar() {
    const chars = 'abcdefghijklmnopqrstuvwxyz';
    return chars[Math.floor(Math.random() * chars.length)];
}

/**
 * Move mouse along a Bézier curve (human-like movement)
 * Humans don't move mice in straight lines - they use curved paths.
 * 
 * @param {number} fromX - Start X coordinate
 * @param {number} fromY - Start Y coordinate
 * @param {number} toX - End X coordinate
 * @param {number} toY - End Y coordinate
 * @param {Document} doc - Target document (defaults to global document)
 * @returns {Promise<void>}
 */
export async function humanMouseMove(fromX, fromY, toX, toY, doc = globalThis.document) {
    const steps = CONFIG.mouse.minSteps + 
                  Math.floor(Math.random() * (CONFIG.mouse.maxSteps - CONFIG.mouse.minSteps));
    
    // Generate control points for quadratic Bézier curve
    // Add some randomness to make the curve more natural
    const controlX = (fromX + toX) / 2 + (Math.random() - 0.5) * CONFIG.mouse.curveVariation * 2;
    const controlY = (fromY + toY) / 2 + (Math.random() - 0.5) * CONFIG.mouse.curveVariation * 2;
    const view = doc?.defaultView || globalThis;
    
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        
        // Quadratic Bézier formula
        const x = Math.pow(1 - t, 2) * fromX + 
                  2 * (1 - t) * t * controlX + 
                  Math.pow(t, 2) * toX;
        const y = Math.pow(1 - t, 2) * fromY + 
                  2 * (1 - t) * t * controlY + 
                  Math.pow(t, 2) * toY;
        
        // Add tiny random jitter for more realism
        const jitterX = (Math.random() - 0.5) * 2;
        const jitterY = (Math.random() - 0.5) * 2;
        
        // Dispatch mouse move event
        if (doc && typeof doc.dispatchEvent === 'function') {
            doc.dispatchEvent(createEvent({ ownerDocument: doc }, 'MouseEvent', 'mousemove', {
                clientX: x + jitterX,
                clientY: y + jitterY,
                bubbles: true,
                cancelable: true,
                view
            }));
        }
        
        // Small delay between steps (variable for more realism)
        await sleep(CONFIG.mouse.stepDelayMs + Math.random() * 5);
    }
}

/**
 * Human-like click on an element
 * Includes mouse movement, hover, and proper click events.
 * 
 * @param {HTMLElement} element - Element to click
 * @param {object} options - Click options
 * @returns {Promise<void>}
 */
export async function humanClick(element, options = {}) {
    if (!element) return;

    const {
        moveFromCurrent = true,
        addHoverDelay = true
    } = options;
    const view = getView(element);
    const doc = getDocument(element);
    
    // Get element position
    const rect = typeof element.getBoundingClientRect === 'function'
        ? element.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 };
    const targetX = rect.left + rect.width / 2 + (Math.random() - 0.5) * 10;
    const targetY = rect.top + rect.height / 2 + (Math.random() - 0.5) * 10;
    
    // Move mouse to element (if enabled)
    if (moveFromCurrent) {
        // Start from a random position (simulating where mouse might be)
        const startX = Math.random() * (view?.innerWidth || 1024);
        const startY = Math.random() * (view?.innerHeight || 768);
        
        await humanMouseMove(startX, startY, targetX, targetY, doc);
    }
    
    // Hover delay
    if (addHoverDelay) {
        await randomDelay(CONFIG.delays.beforeClick.min, CONFIG.delays.beforeClick.max);
    }
    
    // Mouse over/enter events
    element.dispatchEvent(createEvent(element, 'MouseEvent', 'mouseover', {
        clientX: targetX,
        clientY: targetY,
        bubbles: true,
        cancelable: true,
        view
    }));
    
    element.dispatchEvent(createEvent(element, 'MouseEvent', 'mouseenter', {
        clientX: targetX,
        clientY: targetY,
        bubbles: true,
        cancelable: true,
        view
    }));
    
    await randomDelay(20, 50);
    
    // Mouse down
    element.dispatchEvent(createEvent(element, 'MouseEvent', 'mousedown', {
        clientX: targetX,
        clientY: targetY,
        button: 0,
        buttons: 1,
        bubbles: true,
        cancelable: true,
        view
    }));
    
    // Brief delay between down and up (human reaction time)
    await randomDelay(50, 120);
    
    // Mouse up
    element.dispatchEvent(createEvent(element, 'MouseEvent', 'mouseup', {
        clientX: targetX,
        clientY: targetY,
        button: 0,
        buttons: 0,
        bubbles: true,
        cancelable: true,
        view
    }));
    
    // Click event
    element.dispatchEvent(createEvent(element, 'MouseEvent', 'click', {
        clientX: targetX,
        clientY: targetY,
        button: 0,
        buttons: 0,
        bubbles: true,
        cancelable: true,
        view
    }));
    
    // Post-click delay
    await randomDelay(CONFIG.delays.afterClick.min, CONFIG.delays.afterClick.max);
}

/**
 * Human-like focus on an element
 * 
 * @param {HTMLElement} element - Element to focus
 * @returns {Promise<void>}
 */
export async function humanFocus(element) {
    if (!element) return;
    await humanClick(element, { moveFromCurrent: false, addHoverDelay: false });
    if (typeof element.focus === 'function') {
        element.focus();
    }
    await randomDelay(50, 150);
}

/**
 * Fill a form field with human-like behavior
 * Combines mouse movement, click, and typing.
 * 
 * @param {HTMLElement} field - Form field to fill
 * @param {string} value - Value to fill
 * @param {object} options - Options
 * @returns {Promise<boolean>} Success
 */
export async function humanFillField(field, value, options = {}) {
    if (!field || value === undefined || value === null) return false;

    const {
        useTyping = true,  // If false, use instant fill (faster but more detectable)
        moveMouse = false  // Mouse movement is slow, disable by default
    } = options;
    
    try {
        const view = getView(field);
        const tagName = field.tagName?.toUpperCase() || '';
        const inputType = field.type?.toLowerCase() || '';

        if (tagName === 'INPUT' && inputType === 'file') {
            return false;
        }

        // Scroll field into view if needed
        if (typeof field.getBoundingClientRect === 'function') {
            const rect = field.getBoundingClientRect();
            const viewportHeight = view?.innerHeight || 0;
            if ((rect.top < 0 || (viewportHeight > 0 && rect.bottom > viewportHeight)) &&
                typeof field.scrollIntoView === 'function') {
                field.scrollIntoView({ behavior: 'smooth', block: 'center' });
                await sleep(300);
            }
        }
        
        // Click/focus the field
        if (moveMouse) {
            await humanClick(field);
        } else {
            if (typeof field.focus === 'function') {
                field.focus();
            }
            await randomDelay(50, 150);
        }
        
        // Fill the value
        if (tagName === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio')) {
            setCheckableFieldValue(field, value);
        } else if (tagName === 'SELECT') {
            if (field.options && field.options.length > 0) {
                const match = findMatchingSelectOption(field, value);
                if (!match) {
                    return false;
                }
                match.selected = true;
                setNativeValue(field, match.value);
            } else {
                setNativeValue(field, String(value));
            }
            await randomDelay(30, 80);
            field.dispatchEvent(createEvent(field, 'Event', 'input', { bubbles: true }));
            await randomDelay(20, 50);
            field.dispatchEvent(createEvent(field, 'Event', 'change', { bubbles: true }));
        } else if (useTyping) {
            await humanType(field, String(value));
        } else {
            setNativeValue(field, String(value));
            
            // Still add small delays for realism
            await randomDelay(30, 80);
            
            field.dispatchEvent(createEvent(field, 'Event', 'input', { bubbles: true }));
            await randomDelay(20, 50);
            field.dispatchEvent(createEvent(field, 'Event', 'change', { bubbles: true }));
        }
        
        // Delay before moving to next field
        await randomDelay(CONFIG.delays.betweenFields.min, CONFIG.delays.betweenFields.max);
        
        return true;
    } catch (error) {
        console.error('[HumanEmulator] Failed to fill field:', error);
        return false;
    }
}

/**
 * Fill multiple fields with delays between them
 * 
 * @param {Array<{field: HTMLElement, value: string}>} fieldValues - Fields and values
 * @param {object} options - Options
 * @returns {Promise<number>} Number of successfully filled fields
 */
export async function humanFillMultipleFields(fieldValues, options = {}) {
    if (!Array.isArray(fieldValues)) return 0;
    let successCount = 0;
    
    for (const { field, value } of fieldValues) {
        const success = await humanFillField(field, value, options);
        if (success) successCount++;
    }
    
    return successCount;
}

/**
 * Quickly fill a field (for when speed is more important than stealth)
 * Still dispatches proper events but without human-like delays.
 * 
 * @param {HTMLElement} field - Field to fill
 * @param {string} value - Value to set
 * @returns {boolean} Success
 */
export function quickFillField(field, value) {
    if (!field || value === undefined || value === null) return false;

    try {
        const tagName = field.tagName?.toUpperCase() || '';
        const inputType = field.type?.toLowerCase() || '';

        if (tagName === 'INPUT' && inputType === 'file') {
            return false;
        }

        if (tagName === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio')) {
            setCheckableFieldValue(field, value);
            field.dispatchEvent(createEvent(field, 'Event', 'blur', { bubbles: true }));
            return true;
        }

        if (tagName === 'SELECT' && field.options && field.options.length > 0) {
            const match = findMatchingSelectOption(field, value);
            if (!match) {
                return false;
            }
            match.selected = true;
            setNativeValue(field, match.value);
        } else {
            setNativeValue(field, String(value));
        }
        
        field.dispatchEvent(createEvent(field, 'Event', 'input', { bubbles: true }));
        field.dispatchEvent(createEvent(field, 'Event', 'change', { bubbles: true }));
        field.dispatchEvent(createEvent(field, 'Event', 'blur', { bubbles: true }));
        
        return true;
    } catch (error) {
        console.error('[HumanEmulator] Quick fill failed:', error);
        return false;
    }
}
