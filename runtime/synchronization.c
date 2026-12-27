#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include <stdalign.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <process.h>
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#endif

enum { PAPER_MUTEX, PAPER_RWLOCK, PAPER_ATOMIC };

typedef struct {
    atomic_size_t references;
    int kind;
    union {
        _Atomic uint64_t value;
#ifdef _WIN32
        SRWLOCK lock;
#else
        pthread_mutex_t mutex;
        pthread_rwlock_t rwlock;
#endif
    } state;
    alignas(max_align_t) unsigned char storage[];
} Shared;

typedef struct {
#ifdef _WIN32
    HANDLE os_thread;
#else
    pthread_t os_thread;
#endif
    void (*run)(void *);
    void *frame;
    size_t result_size;
} Thread;

static void fail(const char *at, const char *message) {
    fprintf(stderr, "%s: runtime error: %s\n", at, message);
    exit(1);
}

static void *allocate(size_t size, const char *at) {
    void *memory = calloc(1, size);
    if (!memory) fail(at, "synchronization allocation failed");
    return memory;
}

Shared *paper_lock_new(int kind, size_t size, const void *value, const char *at) {
    if (size > SIZE_MAX - sizeof(Shared)) fail(at, "lock payload exceeds address space");
    Shared *shared = allocate(sizeof(Shared) + size, at);
    atomic_init(&shared->references, 1);
    shared->kind = kind;
    if (size) memcpy(shared->storage, value, size);
#ifdef _WIN32
    InitializeSRWLock(&shared->state.lock);
#else
    int error = kind == PAPER_MUTEX ? pthread_mutex_init(&shared->state.mutex, NULL)
                                   : pthread_rwlock_init(&shared->state.rwlock, NULL);
    if (error) fail(at, "cannot initialize lock");
#endif
    return shared;
}

Shared *paper_atomic_new(uint64_t value, const char *at) {
    Shared *shared = allocate(sizeof(Shared), at);
    atomic_init(&shared->references, 1);
    shared->kind = PAPER_ATOMIC;
    atomic_init(&shared->state.value, value);
    return shared;
}

void paper_shared_retain(Shared *shared) {
    atomic_fetch_add_explicit(&shared->references, 1, memory_order_relaxed);
}

void paper_shared_release(Shared *shared) {
    if (!shared || atomic_fetch_sub_explicit(&shared->references, 1, memory_order_acq_rel) != 1) return;
#ifndef _WIN32
    if (shared->kind == PAPER_MUTEX) pthread_mutex_destroy(&shared->state.mutex);
    if (shared->kind == PAPER_RWLOCK) pthread_rwlock_destroy(&shared->state.rwlock);
#endif
    free(shared);
}

void *paper_lock_acquire(Shared *shared, int read_only, const char *at) {
#ifdef _WIN32
    (void)at;
    if (read_only) AcquireSRWLockShared(&shared->state.lock);
    else AcquireSRWLockExclusive(&shared->state.lock);
#else
    int error;
    if (shared->kind == PAPER_MUTEX) error = pthread_mutex_lock(&shared->state.mutex);
    else if (read_only) error = pthread_rwlock_rdlock(&shared->state.rwlock);
    else error = pthread_rwlock_wrlock(&shared->state.rwlock);
    if (error) fail(at, "cannot acquire lock");
#endif
    return shared->storage;
}

void paper_lock_release(Shared *shared, int read_only, const char *at) {
#ifdef _WIN32
    (void)at;
    if (read_only) ReleaseSRWLockShared(&shared->state.lock);
    else ReleaseSRWLockExclusive(&shared->state.lock);
#else
    (void)read_only;
    int error = shared->kind == PAPER_MUTEX ? pthread_mutex_unlock(&shared->state.mutex)
                                           : pthread_rwlock_unlock(&shared->state.rwlock);
    if (error) fail(at, "cannot release lock");
#endif
}

uint64_t paper_atomic_load(Shared *shared) {
    return atomic_load(&shared->state.value);
}

void paper_atomic_store(Shared *shared, uint64_t value) {
    atomic_store(&shared->state.value, value);
}

uint64_t paper_atomic_swap(Shared *shared, uint64_t value) {
    return atomic_exchange(&shared->state.value, value);
}

int paper_atomic_compareExchange(Shared *shared, uint64_t expected, uint64_t replacement) {
    return atomic_compare_exchange_strong(&shared->state.value, &expected, replacement);
}

void *paper_thread_frame_new(size_t size, const char *at) {
    return allocate(size, at);
}

#ifdef _WIN32
static unsigned __stdcall run_thread(void *argument) {
#else
static void *run_thread(void *argument) {
#endif
    Thread *thread = argument;
    thread->run(thread->frame);
    return 0;
}

Thread *paper_thread_start(void *frame, void (*run)(void *), size_t result_size, const char *at) {
    Thread *thread = allocate(sizeof(Thread), at);
    thread->frame = frame;
    thread->run = run;
    thread->result_size = result_size;
#ifdef _WIN32
    thread->os_thread = (HANDLE)_beginthreadex(NULL, 0, run_thread, thread, 0, NULL);
    if (!thread->os_thread) fail(at, "cannot create OS thread");
#else
    if (pthread_create(&thread->os_thread, NULL, run_thread, thread)) fail(at, "cannot create OS thread");
#endif
    return thread;
}

void paper_thread_join(Thread *thread, void *result, const char *at) {
    if (!thread) return;
#ifdef _WIN32
    if (WaitForSingleObject(thread->os_thread, INFINITE) != WAIT_OBJECT_0) fail(at, "cannot join OS thread");
    CloseHandle(thread->os_thread);
#else
    if (pthread_join(thread->os_thread, NULL)) fail(at, "cannot join OS thread");
#endif
    if (result && thread->result_size) memcpy(result, thread->frame, thread->result_size);
    free(thread->frame);
    free(thread);
}

void paper_thread_yield(void) {
#ifdef _WIN32
    SwitchToThread();
#else
    sched_yield();
#endif
}
