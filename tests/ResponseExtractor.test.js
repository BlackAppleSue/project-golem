const ResponseExtractor = require('../src/core/ResponseExtractor');
const ResponseParser = require('../src/utils/ResponseParser');

function createMockBubble(text) {
    return {
        innerText: text,
        closest: () => null,
        parentElement: null,
    };
}

function setupMockDocument({ bubbles = [], stopVisible = false, streaming = false, errorText = null } = {}) {
    const state = { bubbles, stopVisible, streaming, errorText };

    global.document = {
        querySelectorAll: (sel) => {
            if (sel === 'button, [role="button"]') {
                return state.stopVisible
                    ? [{
                        offsetHeight: 32,
                        innerText: 'Stop',
                        textContent: 'Stop',
                        getAttribute: (name) => (name === 'aria-label' ? 'Stop response' : ''),
                    }]
                    : [];
            }
            return state.bubbles;
        },
        querySelector: (sel) => {
            if (sel.includes('.generating')) {
                return state.streaming ? {} : null;
            }
            if (state.errorText && (sel === '.error-container' || sel === '[role="alert"]')) {
                return {
                    offsetHeight: 24,
                    innerText: state.errorText,
                    textContent: state.errorText,
                };
            }
            return null;
        },
    };

    return state;
}

const mockPage = {
    evaluate: (fn, ...args) => fn(...args),
};

const FAST_TIMINGS = {
    pollInterval: 10,
    stableIdle: 2,
    stableComplete: 4,
    stableThinking: 6,
    timeout: 120,
};

describe('ResponseExtractor', () => {
    afterEach(() => {
        delete global.document;
    });

    test('returns ENVELOPE_COMPLETE immediately when BEGIN and END tags are present', async () => {
        setupMockDocument({
            bubbles: [createMockBubble('[[BEGIN:abcd]][GOLEM_REPLY]Hi![[END:abcd]]')],
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 }, FAST_TIMINGS
        );

        expect(res).toEqual({
            status: 'ENVELOPE_COMPLETE',
            text: '[GOLEM_REPLY]Hi!',
        });
    });

    test('returns raw text on FALLBACK_DIFF when Gemini replies without envelope tags', async () => {
        setupMockDocument({
            bubbles: [createMockBubble('Hello! How can I help you today?')],
            stopVisible: false,
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 }, FAST_TIMINGS
        );

        expect(res.status).toBe('FALLBACK_DIFF');
        expect(res.text).toBe('Hello! How can I help you today?');

        const cleaned = ResponseExtractor.cleanResponse(res.text, '[[BEGIN:abcd]]', '[[END:abcd]]');
        const parsed = ResponseParser.parse(cleaned);
        expect(parsed.reply).toBe('Hello! How can I help you today?');
    });

    test('detects duplicate reply text via bubble count increase instead of hanging until timeout', async () => {
        const repeated = 'Hello! How can I help you today?';
        setupMockDocument({
            bubbles: [createMockBubble(repeated), createMockBubble(repeated)],
            stopVisible: false,
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: repeated, count: 1 }, FAST_TIMINGS
        );

        expect(res.status).toBe('FALLBACK_DIFF');
        expect(res.text).toBe(repeated);
    });

    test('times out cleanly when bubbles.length === 0 instead of hanging forever', async () => {
        setupMockDocument({ bubbles: [] });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 }, FAST_TIMINGS
        );

        expect(res).toEqual({ status: 'TIMEOUT', text: '' });
    });

    test('detects PLATFORM_ERROR even when no response bubbles exist yet', async () => {
        setupMockDocument({
            bubbles: [],
            errorText: 'Something went wrong. Please try again.',
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 }, FAST_TIMINGS
        );

        expect(res).toEqual({
            status: 'PLATFORM_ERROR',
            text: 'Something went wrong. Please try again.',
        });
    });

    test('returns ENVELOPE_TRUNCATED when BEGIN exists without END and generation stops', async () => {
        setupMockDocument({
            bubbles: [createMockBubble('[[BEGIN:abcd]][GOLEM_REPLY]Truncated reply')],
            stopVisible: false,
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 }, FAST_TIMINGS
        );

        expect(res).toEqual({
            status: 'ENVELOPE_TRUNCATED',
            text: '[GOLEM_REPLY]Truncated reply',
        });
    });

    test('ignores unrelated document-level aria-busy elements outside the response container', async () => {
        setupMockDocument({
            bubbles: [createMockBubble('Unformatted reply while sidebar busy')],
            stopVisible: false,
            streaming: true,
        });

        const start = Date.now();
        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', { text: '', count: 0 },
            { pollInterval: 10, stableIdle: 2, stableComplete: 4, stableThinking: 25, timeout: 500 }
        );
        const elapsed = Date.now() - start;

        expect(res).toEqual({
            status: 'FALLBACK_DIFF',
            text: 'Unformatted reply while sidebar busy',
        });
        expect(elapsed < 200).toBe(true);
    });

    test('remains backwards-compatible when baseline is passed as a plain string', async () => {
        setupMockDocument({
            bubbles: [createMockBubble('Plain untagged answer')],
            stopVisible: false,
        });

        const res = await ResponseExtractor.waitForResponse(
            mockPage, '.markdown', '[[BEGIN:abcd]]', '[[END:abcd]]', 'Previous answer', FAST_TIMINGS
        );

        expect(res).toEqual({
            status: 'FALLBACK_DIFF',
            text: 'Plain untagged answer',
        });
    });
});
