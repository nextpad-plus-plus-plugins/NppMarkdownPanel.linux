// TaskScan.h — pure source-scan for GFM task-list markers (checkbox
// write-back). Header-only so test/task_scan_test.mm can exercise it
// without linking the plugin. See NppMarkdownPanel.mm for the caller.
#pragma once
#include <string>
#include <cctype>
#include <cstdint>

// Byte offset of the bracket-interior character of the `index`-th (0-based)
// GFM task marker in `text`, or -1. Mirrors how marked recognizes task items,
// in line order (= checkbox DOM order): a list bullet (-, *, + or 1. / 1)),
// whitespace, then "[ ]"/"[x]" followed by a space or tab. Blockquote
// prefixes are stripped (tasks inside quotes render as checkboxes too);
// fenced code blocks (``` / ~~~) are skipped. Indented-code context is NOT
// modeled — the caller re-verifies the expected old state of the exact
// character before replacing, which turns any residual mapping drift into a
// silent no-op instead of a wrong edit.
inline intptr_t nmpTaskMarkerOffset(const std::string &text, intptr_t index) {
    size_t pos = 0;
    const size_t n = text.size();
    bool inFence = false;
    char fenceChar = 0;
    int fenceLen = 0;
    intptr_t seen = 0;
    while (pos <= n) {
        size_t eol = text.find('\n', pos);
        size_t lineEnd = (eol == std::string::npos) ? n : eol;
        size_t i = pos;
        size_t ws = 0;
        while (i < lineEnd && (text[i] == ' ' || text[i] == '\t')) { i++; ws++; }

        // Fence open/close: ``` or ~~~ (3+), at most 3 leading spaces.
        if (ws <= 3 && i < lineEnd && (text[i] == '`' || text[i] == '~')) {
            char c = text[i];
            int run = 0;
            size_t j = i;
            while (j < lineEnd && text[j] == c) { run++; j++; }
            if (run >= 3) {
                if (!inFence) { inFence = true; fenceChar = c; fenceLen = run; }
                else if (c == fenceChar && run >= fenceLen) { inFence = false; }
                if (eol == std::string::npos) break;
                pos = eol + 1;
                continue;
            }
        }

        if (!inFence) {
            // Strip "> " blockquote prefixes — tasks in quotes still render.
            while (i < lineEnd && text[i] == '>') {
                i++;
                while (i < lineEnd && (text[i] == ' ' || text[i] == '\t')) i++;
            }
            size_t j = i;
            bool bullet = false;
            if (j < lineEnd && (text[j] == '-' || text[j] == '*' || text[j] == '+')) {
                j++; bullet = true;
            } else if (j < lineEnd && isdigit((unsigned char)text[j])) {
                size_t k = j;
                while (k < lineEnd && isdigit((unsigned char)text[k])) k++;
                if (k < lineEnd && (text[k] == '.' || text[k] == ')')) { j = k + 1; bullet = true; }
            }
            if (bullet && j < lineEnd && (text[j] == ' ' || text[j] == '\t')) {
                while (j < lineEnd && (text[j] == ' ' || text[j] == '\t')) j++;
                if (j + 3 < lineEnd && text[j] == '[' &&
                    (text[j+1] == ' ' || text[j+1] == 'x' || text[j+1] == 'X') &&
                    text[j+2] == ']' &&
                    (text[j+3] == ' ' || text[j+3] == '\t')) {
                    if (seen == index) return (intptr_t)(j + 1);
                    seen++;
                }
            }
        }

        if (eol == std::string::npos) break;
        pos = eol + 1;
    }
    return -1;
}
