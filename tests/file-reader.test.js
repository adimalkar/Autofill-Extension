import test from 'node:test';
import assert from 'node:assert/strict';

import {
    getFileExtension,
    isSupported,
    validateFile,
    readPDF,
    readDOCX,
    readResumeFile
} from '../extension/lib/resume-parser/file-reader.js';

function withMockedGlobals(mocks, fn) {
    const originals = new Map();
    for (const [key, value] of Object.entries(mocks)) {
        originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
        if (value === undefined) {
            delete globalThis[key];
        } else {
            Object.defineProperty(globalThis, key, {
                value,
                configurable: true,
                writable: true
            });
        }
    }
    const restore = () => {
        for (const [key, desc] of originals.entries()) {
            if (desc) {
                Object.defineProperty(globalThis, key, desc);
            } else {
                delete globalThis[key];
            }
        }
    };
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (err) {
        restore();
        throw err;
    }
}

test('getFileExtension and isSupported handle whitespace, dotfiles, and non-strings safely', () => {
    assert.equal(getFileExtension('resume.pdf'), 'pdf');
    assert.equal(getFileExtension('my.resume.DOCX  '), 'docx');
    assert.equal(getFileExtension('.gitignore'), '');
    assert.equal(getFileExtension('.pdf'), '');
    assert.equal(getFileExtension('resume.'), '');
    assert.equal(getFileExtension('README'), '');
    assert.equal(getFileExtension(null), '');
    assert.equal(getFileExtension(undefined), '');
    assert.equal(getFileExtension(123), '');

    assert.equal(isSupported('resume.pdf'), true);
    assert.equal(isSupported('  resume.TXT '), true);
    assert.equal(isSupported('.pdf'), false);
    assert.equal(isSupported('resume.exe'), false);
    assert.equal(isSupported(null), false);
});

test('validateFile rejects missing, malformed, out-of-range, and unsupported files', () => {
    assert.deepEqual(validateFile(null), { valid: false, error: 'No file provided' });
    assert.equal(validateFile({ name: '', size: 500 }).valid, false);
    assert.equal(validateFile({ name: '   ', size: 500 }).valid, false);
    assert.equal(validateFile({ name: null, size: 500 }).valid, false);
    assert.equal(validateFile({ name: 'resume.pdf', size: NaN }).valid, false);
    assert.equal(validateFile({ name: 'resume.pdf', size: -10 }).valid, false);
    assert.equal(validateFile({ name: 'resume.pdf' }).valid, false);
    assert.equal(validateFile({ name: 'resume.pdf', size: 50 }).valid, false);
    assert.equal(validateFile({ name: 'resume.pdf', size: 11 * 1024 * 1024 }).valid, false);
    assert.equal(validateFile({ name: '.pdf', size: 500 }).valid, false);
    assert.deepEqual(validateFile({ name: 'resume.PDF', size: 1024 }), { valid: true, error: null });
});

test('readResumeFile guards invalid file inputs and extracts/cleans TXT resumes', async () => {
    await assert.rejects(() => readResumeFile(null), /No valid file provided/);
    await assert.rejects(() => readResumeFile({ name: 42 }), /No valid file provided/);
    await assert.rejects(() => readResumeFile({ name: 'notes.md' }), /Unsupported file format/);

    const events = [];
    await withMockedGlobals({
        FileReader: class MockFileReader {
            readAsText(file) {
                queueMicrotask(() => {
                    this.onload({ target: { result: file._content } });
                });
            }
        }
    }, async () => {
        const result = await readResumeFile(
            {
                name: 'resume.TXT ',
                size: 120,
                _content: '  Ada   Lovelace\r\n\r\n\r\n   Engineer\t\tLead  '
            },
            (evt) => events.push(evt.status)
        );
        assert.equal(result.format, 'txt');
        assert.equal(result.pages, 1);
        assert.equal(result.text, 'Ada Lovelace\n\nEngineer Lead');
        assert.deepEqual(events, ['loading', 'complete']);
    });
});

test('readPDF and readDOCX handle failed script cleanup and retry cleanly without global File', async () => {
    const scripts = [];
    let attempt = 0;

    const mockHead = {
        appendChild(node) {
            scripts.push(node);
            attempt += 1;
            queueMicrotask(() => {
                if (attempt === 1) {
                    node.onerror();
                } else {
                    globalThis.window.pdfjsLib = {
                        GlobalWorkerOptions: {},
                        getDocument: () => ({
                            promise: Promise.resolve({
                                numPages: 1,
                                getPage: async () => ({
                                    getTextContent: async () => ({
                                        items: [{ str: 'Hello' }, { str: 'PDF' }]
                                    })
                                })
                            })
                        })
                    };
                    node.onload();
                }
            });
        }
    };

    const mockDoc = {
        head: mockHead,
        querySelector: (selector) => {
            const match = selector.match(/script\[data-src="([^"]+)"\]/);
            if (!match) return null;
            return scripts.find(s => s.dataset.src === match[1]) || null;
        },
        createElement: () => ({
            dataset: {},
            remove() {
                const idx = scripts.indexOf(this);
                if (idx !== -1) scripts.splice(idx, 1);
            }
        })
    };

    await withMockedGlobals({
        File: undefined,
        document: mockDoc,
        window: {}
    }, async () => {
        const fakePdf = {
            arrayBuffer: async () => new ArrayBuffer(8)
        };
        // First load fails and must clean up the broken <script> tag
        await assert.rejects(() => readPDF(fakePdf), /PDF\.js library failed to load/);
        assert.equal(scripts.length, 0);

        // Retry succeeds now that the failed <script> tag was removed
        const text = await readPDF(fakePdf);
        assert.equal(text, 'Hello PDF');
        assert.equal(scripts.length, 1);
        assert.equal(
            globalThis.window.pdfjsLib.GlobalWorkerOptions.workerSrc,
            'lib/vendor/pdf.worker.min.js'
        );

        // readDOCX also works with Blob/file-like objects without global File
        globalThis.window.mammoth = {
            extractRawText: async ({ arrayBuffer }) => ({
                value: `DOCX bytes:${arrayBuffer.byteLength}`
            })
        };
        mockHead.appendChild = (node) => {
            scripts.push(node);
            queueMicrotask(() => node.onload());
        };
        const docxText = await readDOCX({
            arrayBuffer: async () => new ArrayBuffer(12)
        });
        assert.equal(docxText, 'DOCX bytes:12');
    });
});
