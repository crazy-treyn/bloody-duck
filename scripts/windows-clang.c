// Blood 0.0.23 selects the DLL CRT. DuckDB's Windows archives use the static CRT.
// Adapt the compiler and final link together. The wrapper supplies CLANG_PATH
// as an absolute wide string and disables Blood's direct lld-link shortcut.
#include <process.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

static const wchar_t *translate(const wchar_t *arg) {
    if (!wcscmp(arg, L"-fms-runtime-lib=dll")) return L"-fms-runtime-lib=static";
    if (!wcscmp(arg, L"-Wl,/NODEFAULTLIB:libcmt")) {
        return L"-Wl,/NODEFAULTLIB:msvcrt,/NODEFAULTLIB:ucrt,/NODEFAULTLIB:vcruntime";
    }
    if (!wcscmp(arg, L"-lmsvcrt")) return L"-llibcmt";
    if (!wcscmp(arg, L"-lucrt")) return L"-llibucrt";
    if (!wcscmp(arg, L"-lvcruntime")) return L"-llibvcruntime";
    return arg;
}

// _wspawnv joins its arguments with spaces. Quote each word for the Windows
// CRT, doubling the backslashes immediately before a quote, including the end.
static wchar_t *quoted(const wchar_t *arg) {
    wchar_t *word = malloc((2 * wcslen(arg) + 3) * sizeof(wchar_t));
    if (!word) return NULL;
    wchar_t *out = word;
    *out++ = L'"';
    for (;;) {
        size_t n = wcsspn(arg, L"\\");
        arg += n;
        if (!*arg || *arg == L'"') n *= 2;
        for (size_t i = 0; i < n; ++i) *out++ = L'\\';
        if (!*arg) break;
        if (*arg == L'"') *out++ = L'\\';
        *out++ = *arg++;
    }
    *out++ = L'"';
    *out = 0;
    return word;
}

int wmain(int argc, wchar_t **argv) {
    wchar_t **args = calloc((size_t)argc + 1, sizeof(*args));
    if (!args) return 1;
    int result = 1;
    for (int i = 0; i < argc; ++i) {
        args[i] = quoted(i ? translate(argv[i]) : CLANG_PATH);
        if (!args[i]) goto cleanup;
    }
    intptr_t code = _wspawnv(_P_WAIT, CLANG_PATH, (const wchar_t *const *)args);
    if (code == -1) {
        perror("Cannot start Clang");
    } else {
        result = (int)code;
    }
cleanup:
    for (int i = 0; i < argc; ++i) free(args[i]);
    free(args);
    return result;
}
