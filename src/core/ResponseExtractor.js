// ============================================================
// 🔍 ResponseExtractor - 回應信封擷取與清理
// ============================================================
const { TIMINGS, LIMITS } = require('./constants');

class ResponseExtractor {
    /**
     * 在瀏覽器內等待 AI 回應信封完成
     * (此函式會傳入 page.evaluate 在瀏覽器上下文中執行)
     *
     * @param {import('puppeteer').Page} page - Puppeteer 頁面實例
     * @param {string} selector - 回應氣泡的 CSS Selector
     * @param {string} startTag - 信封開始標籤
     * @param {string} endTag - 信封結束標籤
     * @param {string|{text: string, count: number}} baseline - 發送前的基準文字 (或含氣泡數量的物件，用於排除舊回應)
     * @param {Object} [timingOverrides] - 選填的計時與閾值覆寫 (主要供測試使用)
     * @returns {Promise<{status: string, text: string}>}
     */
    static async waitForResponse(page, selector, startTag, endTag, baseline, timingOverrides = {}) {
        const stableComplete = timingOverrides.stableComplete ?? LIMITS.STABLE_THRESHOLD_COMPLETE;
        const stableIdle = timingOverrides.stableIdle ?? LIMITS.STABLE_THRESHOLD_IDLE;
        const stableThinking = timingOverrides.stableThinking ?? LIMITS.STABLE_THRESHOLD_THINKING;
        const pollInterval = timingOverrides.pollInterval ?? TIMINGS.POLL_INTERVAL;
        const timeout = timingOverrides.timeout ?? TIMINGS.TIMEOUT;

        const oldText = typeof baseline === 'string' ? baseline : ((baseline && baseline.text) || '');
        const oldCount = (baseline && typeof baseline.count === 'number') ? baseline.count : -1;

        return page.evaluate(
            async (sel, sTag, eTag, _oldText, _oldCount, _stableComplete, _stableIdle, _stableThinking, _pollInterval, _timeout) => {
                return new Promise((resolve) => {
                    const startTime = Date.now();
                    let stableCount = 0;
                    let lastCheckText = "";

                    const isGenerating = (responseContainer) => {
                        const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
                        const hasVisibleStop = buttons.some((b) => {
                            if (b.offsetHeight <= 0) return false;
                            const txt = (b.innerText || b.textContent || "").trim();
                            const aria = (b.getAttribute('aria-label') || "").trim().toLowerCase();
                            if (['停止', 'Stop', '中斷', 'Stop response', '停止回應'].includes(txt)) {
                                return true;
                            }
                            return aria === 'stop' ||
                                aria === '停止' ||
                                aria.includes('stop response') ||
                                aria.includes('停止回應');
                        });
                        if (hasVisibleStop) return true;

                        if (responseContainer) {
                            const attrBusy = typeof responseContainer.getAttribute === 'function' &&
                                responseContainer.getAttribute('aria-busy') === 'true';
                            if (attrBusy) return true;
                            if (typeof responseContainer.querySelector === 'function') {
                                const streaming = responseContainer.querySelector('.generating, .is-generating, [aria-busy="true"]');
                                if (streaming) return true;
                            }
                        }
                        return false;
                    };

                    const checkPlatformError = () => {
                        const errorSelectors = ['header-error-bar', '.error-container', '[role="alert"]', '.model-error-message'];
                        for (const s of errorSelectors) {
                            const el = document.querySelector(s);
                            if (el && el.offsetHeight > 0) {
                                const txt = (el.innerText || el.textContent || "").trim();
                                if (txt.includes('暫時無法') || txt.includes('Something went wrong') || txt.includes('error') || txt.includes('無法回應')) {
                                    return txt;
                                }
                            }
                        }
                        return null;
                    };

                    const check = async () => {
                        // 總超時時間上限 (必須放在最前面，避免 bubbles.length === 0 時永久卡死)
                        if (Date.now() - startTime > _timeout) {
                            resolve({ status: 'TIMEOUT', text: '' });
                            return;
                        }

                        // ✨ [條件 0：平台錯誤攔截] 偵測 Google Gemini 是否顯示紅字錯誤
                        const platformErrorStatus = checkPlatformError();
                        if (platformErrorStatus) {
                            resolve({ status: 'PLATFORM_ERROR', text: platformErrorStatus });
                            return;
                        }

                        const bubbles = document.querySelectorAll(sel);
                        if (bubbles.length === 0) {
                            setTimeout(check, _pollInterval);
                            return;
                        }

                        let currentLastBubble = bubbles[bubbles.length - 1];
                        let container = currentLastBubble.closest('model-response') ||
                            currentLastBubble.closest('.markdown') ||
                            currentLastBubble.closest('.model-response-text') ||
                            currentLastBubble.parentElement ||
                            currentLastBubble;

                        const rawText = (container.innerText || "").trim();
                        const startIndex = rawText.indexOf(sTag);
                        const endIndex = rawText.indexOf(eTag);

                        // ✨ [條件 1：完美信封] 看到 END 標籤，瞬間打包回傳
                        if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
                            const content = rawText.substring(startIndex + sTag.length, endIndex).trim();
                            resolve({ status: 'ENVELOPE_COMPLETE', text: content });
                            return;
                        }

                        // 計算文字穩定度
                        if (rawText === lastCheckText) {
                            stableCount++;
                        } else {
                            stableCount = 0;
                        }
                        lastCheckText = rawText;

                        const generating = isGenerating(container);
                        const hasNewBubble = _oldCount >= 0 && bubbles.length > _oldCount;
                        const hasTextChanged = rawText !== _oldText.trim();
                        const isSystemEcho = rawText.includes('SYSTEM: Please WRAP') ||
                            rawText.includes('[SYSTEM: CRITICAL PROTOCOL REMINDER');
                        const hasNewResponse = Boolean(rawText) && !isSystemEcho && (hasNewBubble || hasTextChanged);

                        if (startIndex !== -1) {
                            // ✨ [條件 2：已經開始回答] 看到 BEGIN，但遲遲沒看到 END (AI 忘記寫)
                            // 若頁面已停止生成則加速返回，否則停頓達門檻即強制截斷回傳
                            if (stableCount >= _stableComplete || (!generating && stableCount >= _stableIdle)) {
                                const content = rawText.substring(startIndex + sTag.length).trim();
                                resolve({ status: 'ENVELOPE_TRUNCATED', text: content });
                                return;
                            }
                        } else if (hasNewResponse) {
                            // ✨ [條件 3：非信封純文字 / Thinking Mode]
                            // 1) 若 Gemini 已停止生成且文字穩定達 _stableIdle，直接回傳 rawText 讓 Parser 走純文字防呆
                            // 2) 若仍在生成/思考中，維持 _stableThinking 容忍度後回傳 rawText，避免永久卡死
                            if ((!generating && stableCount >= _stableIdle) || stableCount >= _stableThinking) {
                                resolve({ status: 'FALLBACK_DIFF', text: rawText });
                                return;
                            }
                        }

                        setTimeout(check, _pollInterval);
                    };
                    check();
                });
            },
            selector, startTag, endTag, oldText, oldCount,
            stableComplete, stableIdle, stableThinking, pollInterval, timeout
        );
    }

    /**
     * 清理回應文字中的信封標籤和系統雜訊
     * @param {string} rawText - 原始回應文字
     * @param {string} startTag - 信封開始標籤
     * @param {string} endTag - 信封結束標籤
     * @returns {string} 清理後的文字
     */
    static cleanResponse(rawText, startTag, endTag) {
        if (!rawText) return '';
        return rawText
            .replace(startTag, '')
            .replace(endTag, '')
            .replace(/\[SYSTEM: Please WRAP.*?\]/s, '')
            .trim();
    }
}

module.exports = ResponseExtractor;
