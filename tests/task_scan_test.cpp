// task_scan_test — asserts for nmpTaskMarkerOffset (checkbox write-back
// source mapping). Build + run:
//   g++ -std=c++17 -I src tests/task_scan_test.cpp -o /tmp/task_scan_test && /tmp/task_scan_test
#include "TaskScan.h"
#include <cstdio>
#include <cstdlib>

static int gChecks = 0, gFails = 0;
#define CHECK(cond, msg) do { gChecks++; if (!(cond)) { gFails++; \
    fprintf(stderr, "[FAIL] %s (line %d)\n", msg, __LINE__); } } while (0)

int main() {
    // Basic bullets: offsets point at the bracket-interior char.
    {
        std::string s = "- [ ] one\n- [x] two\n- [X] three\n";
        CHECK(nmpTaskMarkerOffset(s, 0) == 3,  "first task offset");
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == ' ', "first interior is space");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == 'x', "second interior is x");
        CHECK(s[nmpTaskMarkerOffset(s, 2)] == 'X', "third interior is X");
        CHECK(nmpTaskMarkerOffset(s, 3) == -1, "index past end");
    }
    // All bullet kinds + ordered lists, nested indentation.
    {
        std::string s = "* [ ] a\n+ [x] b\n1. [ ] c\n12) [X] d\n    - [ ] nested\n";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == ' ', "star bullet");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == 'x', "plus bullet");
        CHECK(s[nmpTaskMarkerOffset(s, 2)] == ' ', "ordered dot");
        CHECK(s[nmpTaskMarkerOffset(s, 3)] == 'X', "ordered paren");
        CHECK(s[nmpTaskMarkerOffset(s, 4)] == ' ', "nested bullet");
        CHECK(nmpTaskMarkerOffset(s, 5) == -1, "no sixth task");
    }
    // Fenced code is skipped — both ``` and ~~~, with info strings.
    {
        std::string s =
            "- [ ] real1\n"
            "```md\n- [ ] fake\n- [x] fake\n```\n"
            "~~~\n* [ ] fake\n~~~\n"
            "- [x] real2\n";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == ' ', "before fence");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == 'x', "after fences");
        CHECK(nmpTaskMarkerOffset(s, 2) == -1, "fenced tasks not counted");
    }
    // Unclosed fence swallows the rest.
    {
        std::string s = "```\n- [ ] fake\n";
        CHECK(nmpTaskMarkerOffset(s, 0) == -1, "unclosed fence");
    }
    // Blockquoted tasks count (marked renders them as checkboxes).
    {
        std::string s = "> - [ ] quoted\n> > * [x] nested quote\n";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == ' ', "quoted task");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == 'x', "double-quoted task");
    }
    // NON-tasks: no trailing space, no bullet, bracket not immediate,
    // bullet without space, inline occurrence.
    {
        std::string s =
            "- [ ]\n"            // no space after ] → marked: not a task
            "[ ] no bullet\n"
            "- x [ ] not first\n"
            "-[ ] glued bullet\n"
            "text - [ ] inline\n"
            "- [y] wrong char\n";
        CHECK(nmpTaskMarkerOffset(s, 0) == -1, "non-tasks all rejected");
    }
    // Trailing content variants: tab after ], task at EOF without newline.
    {
        std::string s = "- [x]\tTab after\n- [ ] last no newline";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == 'x', "tab after bracket");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == ' ', "task on final line");
    }
    // CRLF endings: the \r rides along as line content; marker still found.
    {
        std::string s = "- [ ] a\r\n- [x] b\r\n";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == ' ', "crlf first");
        CHECK(s[nmpTaskMarkerOffset(s, 1)] == 'x', "crlf second");
    }
    // Four-backtick fence containing a three-backtick line stays open.
    {
        std::string s = "````\n```\n- [ ] fake\n````\n- [x] real\n";
        CHECK(s[nmpTaskMarkerOffset(s, 0)] == 'x', "long fence nesting");
        CHECK(nmpTaskMarkerOffset(s, 1) == -1, "inner task not counted");
    }

    printf("%d checks, %d failures\n", gChecks, gFails);
    return gFails ? 1 : 0;
}
