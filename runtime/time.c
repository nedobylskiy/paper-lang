#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#include <stdatomic.h>
#include <windows.h>
#else
#include <time.h>
#endif

#define NS_PER_SECOND UINT64_C(1000000000)

static void clock_failure(const char *at) {
    fprintf(stderr, "%s: runtime error: cannot read the monotonic clock\n", at);
    exit(1);
}

uint64_t paper_monotonic_now(const char *at) {
#ifdef _WIN32
    static _Atomic uint64_t cached_frequency;
    uint64_t frequency = atomic_load_explicit(&cached_frequency, memory_order_relaxed);
    LARGE_INTEGER counter;
    if (!frequency) {
        LARGE_INTEGER result;
        if (!QueryPerformanceFrequency(&result) || result.QuadPart <= 0) clock_failure(at);
        frequency = (uint64_t)result.QuadPart;
        atomic_store_explicit(&cached_frequency, frequency, memory_order_relaxed);
    }
    if (!QueryPerformanceCounter(&counter) || counter.QuadPart < 0) clock_failure(at);
    uint64_t ticks = (uint64_t)counter.QuadPart;
    uint64_t seconds = ticks / frequency;
    uint64_t fraction = (__uint128_t)(ticks % frequency) * NS_PER_SECOND / frequency;
#else
    struct timespec counter;
    if (clock_gettime(CLOCK_MONOTONIC, &counter) || counter.tv_sec < 0) clock_failure(at);
    uint64_t seconds = (uint64_t)counter.tv_sec;
    uint64_t fraction = (uint64_t)counter.tv_nsec;
#endif
    if (seconds > (UINT64_MAX - fraction) / NS_PER_SECOND) clock_failure(at);
    return seconds * NS_PER_SECOND + fraction;
}
