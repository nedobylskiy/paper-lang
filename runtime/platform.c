#include <stdio.h>
#include <stdlib.h>
#include <stdatomic.h>

#ifdef _WIN32
#include <windows.h>

FILE *paper_console_stream(int error) {
    return error ? stderr : stdout;
}

void paper_write_error(const char *text, size_t length) {
    fwrite(text, 1, length, stderr);
}

static HMODULE open_library(const char *library) {
    int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, library, -1, NULL, 0);
    if (!length) return NULL;
    wchar_t *path = calloc((size_t)length, sizeof(*path));
    if (!path) {
        SetLastError(ERROR_NOT_ENOUGH_MEMORY);
        return NULL;
    }
    HMODULE handle = NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, library, -1, path, length)) {
        handle = LoadLibraryW(path);
    }
    DWORD error = GetLastError();
    free(path);
    SetLastError(error);
    return handle;
}

void *paper_foreign_symbol(_Atomic(void *) *cache, const char *library, const char *name, const char *at) {
    void *cached = atomic_load_explicit(cache, memory_order_acquire);
    if (cached) return cached;
    HMODULE handle = open_library(library);
    if (!handle) {
        fprintf(stderr, "%s: runtime error: cannot load shared library '%s' (Windows error %lu)\n",
                at, library, (unsigned long)GetLastError());
        exit(1);
    }
    FARPROC symbol = GetProcAddress(handle, name);
    if (!symbol) {
        fprintf(stderr, "%s: runtime error: cannot find symbol '%s' in '%s' (Windows error %lu)\n",
                at, name, library, (unsigned long)GetLastError());
        exit(1);
    }
    if (atomic_compare_exchange_strong(cache, &cached, (void *)symbol)) return (void *)symbol;
    FreeLibrary(handle);
    return cached;
}
#else
#include <dlfcn.h>

void *paper_foreign_symbol(_Atomic(void *) *cache, const char *library, const char *name, const char *at) {
    void *cached = atomic_load_explicit(cache, memory_order_acquire);
    if (cached) return cached;
    void *handle = dlopen(library, RTLD_NOW | RTLD_LOCAL);
    if (!handle) {
        fprintf(stderr, "%s: runtime error: cannot load shared library '%s': %s\n", at, library, dlerror());
        exit(1);
    }
    dlerror();
    void *symbol = dlsym(handle, name);
    const char *error = dlerror();
    if (error || !symbol) {
        fprintf(stderr, "%s: runtime error: cannot find symbol '%s' in '%s': %s\n",
                at, name, library, error ? error : "null symbol address");
        exit(1);
    }
    if (atomic_compare_exchange_strong(cache, &cached, symbol)) return symbol;
    dlclose(handle);
    return cached;
}
#endif
