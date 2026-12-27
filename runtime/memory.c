#define _POSIX_C_SOURCE 200809L
#define _FILE_OFFSET_BITS 64
#include "memory.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <io.h>
#else
#include <unistd.h>
#endif

enum { PAGE_BYTES = 4096, ARENA_BYTES = 65536 };

typedef struct ArenaBlock {
    struct ArenaBlock *next;
    size_t available;
    size_t used;
    max_align_t alignment;
    unsigned char data[];
} ArenaBlock;

typedef struct Page {
    struct Page *next;
    PaperBuffer owner;
    uint64_t offset;
    size_t bytes;
    bool dirty;
    unsigned char data[PAGE_BYTES];
} Page;

struct PaperDomain {
    uint32_t manager;
    bool exportable;
    uint64_t budget;
    uint64_t resident;
    uint64_t peak;
    uint64_t logical;
    uint64_t live;
    uint64_t faults;
    uint64_t evictions;
    uint64_t read_bytes;
    uint64_t write_bytes;
    uint64_t file_end;
    FILE *disk;
    Page *pages;
    ArenaBlock *arena;
};

typedef union {
    max_align_t alignment;
    struct { PaperDomain *home; uint64_t size; } object;
} Allocation;

typedef struct {
    PaperDomain *home;
    unsigned char *data;
    uint64_t offset;
    uint64_t bytes;
    uint32_t generation;
    uint32_t next_free;
} BufferSlot;

static PaperDomain default_domain = { .manager = PAPER_HEAP, .exportable = true };
static BufferSlot *slots;
static uint32_t count;
static uint32_t capacity;
static uint32_t free_slot;

static _Noreturn void fail(const char *at, const char *message) {
    fprintf(stderr, "%s: runtime error: %s\n", at, message);
    exit(1);
}

static PaperDomain *domain(PaperDomain *home) {
    return home ? home : &default_domain;
}

static uint64_t add(uint64_t a, uint64_t b, const char *at) {
    if (b > UINT64_MAX - a) fail(at, "memory size overflow");
    return a + b;
}

static uint64_t multiply(uint64_t a, uint64_t b, const char *at) {
    if (b && a > UINT64_MAX / b) fail(at, "memory size overflow");
    return a * b;
}

static void *allocate(size_t size, const char *at) {
    void *result = malloc(size);
    if (!result) fail(at, "allocation failed");
    return result;
}

static void disk_io(PaperDomain *home, Page *page, bool write, const char *at) {
    size_t done = 0;
#ifdef _WIN32
    if (_fseeki64(home->disk, (int64_t)page->offset, SEEK_SET)) fail(at, "cannot seek tiered memory backing file");
    done = write ? fwrite(page->data, 1, page->bytes, home->disk)
                 : fread(page->data, 1, page->bytes, home->disk);
    if (done != page->bytes || (write && fflush(home->disk))) {
        fail(at, write ? "tiered memory write failed" : "tiered memory read failed");
    }
#else
    int fd = fileno(home->disk);
    while (done < page->bytes) {
        size_t left = page->bytes - done;
        off_t offset = (off_t)(page->offset + done);
        ssize_t result = write ? pwrite(fd, page->data + done, left, offset)
                               : pread(fd, page->data + done, left, offset);
        if (result < 0 && errno == EINTR) continue;
        if (result <= 0) fail(at, write ? "tiered memory write failed" : "tiered memory read failed");
        done += (size_t)result;
    }
#endif
    if (write) home->write_bytes += done;
    else home->read_bytes += done;
}

static void evict(PaperDomain *home, const char *at) {
    Page **link = &home->pages;
    while ((*link)->next) link = &(*link)->next;
    Page *page = *link;
    if (page->dirty) disk_io(home, page, true, at);
    *link = NULL;
    free(page);
    home->resident -= sizeof(Page);
    home->evictions++;
}

static void account(PaperDomain *home, uint64_t bytes, const char *at) {
    if (home->manager == PAPER_TIERED) {
        if (bytes > home->budget) fail(at, "memory domain RAM budget exceeded");
        while (home->resident > home->budget - bytes && home->pages) evict(home, at);
        if (home->resident > home->budget - bytes) fail(at, "memory domain RAM budget exceeded");
    }
    home->resident = add(home->resident, bytes, at);
    if (home->peak < home->resident) home->peak = home->resident;
}

static Page *page_for(PaperDomain *home, PaperBuffer handle, uint64_t start, size_t bytes, const char *at) {
    Page **link = &home->pages;
    while (*link && ((*link)->owner != handle || (*link)->offset != start)) link = &(*link)->next;
    Page *page = *link;
    if (page) {
        *link = page->next;
    } else {
        account(home, sizeof(Page), at);
        page = allocate(sizeof(Page), at);
        page->owner = handle;
        page->offset = start;
        page->bytes = bytes;
        page->dirty = false;
        disk_io(home, page, false, at);
        home->faults++;
    }
    page->next = home->pages;
    home->pages = page;
    return page;
}

static void discard_pages(PaperDomain *home, PaperBuffer handle) {
    Page **link = &home->pages;
    while (*link) {
        Page *page = *link;
        if (page->owner != handle) {
            link = &page->next;
            continue;
        }
        *link = page->next;
        free(page);
        home->resident -= sizeof(Page);
    }
}

static void *arena_alloc(PaperDomain *home, size_t size, const char *at) {
    const size_t alignment = _Alignof(max_align_t);
    size_t aligned = add(size, alignment - 1, at) / alignment * alignment;
    ArenaBlock *block = home->arena;
    if (!block || block->available - block->used < aligned) {
        size_t bytes = aligned > ARENA_BYTES ? aligned : ARENA_BYTES;
        size_t total = add(sizeof(ArenaBlock), bytes, at);
        account(home, total, at);
        block = allocate(total, at);
        block->next = home->arena;
        block->available = bytes;
        block->used = 0;
        home->arena = block;
    }
    void *result = block->data + block->used;
    block->used += aligned;
    memset(result, 0, size);
    return result;
}

static void *physical_alloc(PaperDomain *home, uint64_t size, const char *at) {
    if (home->manager == PAPER_ARENA) return arena_alloc(home, size, at);
    account(home, size, at);
    void *memory = calloc(1, size);
    if (!memory) fail(at, "allocation failed");
    return memory;
}

static void physical_free(PaperDomain *home, void *object, uint64_t bytes) {
    if (home->manager == PAPER_ARENA) return;
    free(object);
    home->resident -= bytes;
}

PaperDomain *paper_domain_open(uint32_t abi, uint32_t manager, uint64_t budget, bool exportable, const char *at) {
    if (abi != PAPER_MEMORY_ABI || manager > PAPER_TIERED) fail(at, "incompatible memory manager ABI");
    if (manager != PAPER_TIERED && budget) fail(at, "memory manager does not accept a RAM budget");
    if (manager == PAPER_TIERED && budget < sizeof(PaperDomain) + sizeof(Page)) {
        fail(at, "memory domain RAM budget cannot hold one page");
    }
    PaperDomain *home = allocate(sizeof(PaperDomain), at);
    *home = (PaperDomain){ .manager = manager, .exportable = exportable, .budget = budget };
    account(home, sizeof(PaperDomain), at);
    if (manager == PAPER_TIERED) {
        home->disk = tmpfile();
        if (!home->disk) fail(at, "cannot open tiered memory backing file");
    }
    return home;
}

void paper_domain_close(PaperDomain *home, const char *at) {
    if (!home) return;
    if (home->live || home->pages) fail(at, "memory domain closed with live allocations");
    if (home->disk && fclose(home->disk)) fail(at, "cannot close tiered memory backing file");
    while (home->arena) {
        ArenaBlock *block = home->arena;
        home->arena = block->next;
        free(block);
    }
    free(home);
}

uint64_t paper_domain_counter(PaperDomain *home, uint32_t counter, const char *at) {
    home = domain(home);
    switch (counter) {
        case PAPER_RESIDENT: return home->resident;
        case PAPER_PEAK: return home->peak;
        case PAPER_LOGICAL: return home->logical;
        case PAPER_FAULTS: return home->faults;
        case PAPER_EVICTIONS: return home->evictions;
        case PAPER_READ_BYTES: return home->read_bytes;
        case PAPER_WRITE_BYTES: return home->write_bytes;
        case PAPER_BUDGET: return home->budget;
        default: fail(at, "unknown memory counter");
    }
}

void *paper_domain_alloc(PaperDomain *home, uint64_t size, const char *at) {
    home = domain(home);
    Allocation *entry = physical_alloc(home, add(sizeof(Allocation), size, at), at);
    entry->object.home = home;
    entry->object.size = size;
    home->live++;
    home->logical = add(home->logical, size, at);
    return entry + 1;
}

PaperDomain *paper_domain_of(void *object) {
    return ((Allocation *)object)[-1].object.home;
}

void paper_domain_require(void *object, PaperDomain *expected, const char *at) {
    if (paper_domain_of(object) != domain(expected)) fail(at, "owned value crosses memory domains");
}

void paper_domain_export(void *object, PaperDomain *destination, const char *at) {
    PaperDomain *source = paper_domain_of(object);
    if (source != domain(destination) && !source->exportable) fail(at, "source memory domain forbids export");
}

void paper_domain_free(void *object) {
    if (!object) return;
    Allocation *entry = (Allocation *)object - 1;
    PaperDomain *home = entry->object.home;
    uint64_t size = entry->object.size;
    home->live--;
    home->logical -= size;
    physical_free(home, entry, sizeof(Allocation) + size);
}

static BufferSlot *lookup(PaperBuffer handle, PaperDomain *home, const char *at) {
    uint32_t id = (uint32_t)handle;
    uint32_t generation = (uint32_t)(handle >> 32);
    if (!id || id > count) fail(at, "invalid or stale memory handle");
    BufferSlot *slot = &slots[id - 1];
    if (!slot->home || slot->generation != generation) fail(at, "invalid or stale memory handle");
    if (slot->home != domain(home)) fail(at, "memory handle belongs to another domain");
    return slot;
}

static BufferSlot *range(PaperBuffer handle, PaperDomain *home, uint64_t offset, uint64_t size, const char *at) {
    if (!handle && !offset && !size) return NULL;
    BufferSlot *slot = lookup(handle, home, at);
    if (offset > slot->bytes || size > slot->bytes - offset) fail(at, "memory access outside buffer");
    return slot;
}

static uint32_t next_slot(const char *at) {
    if (free_slot) {
        uint32_t id = free_slot;
        free_slot = slots[id - 1].next_free;
        return id;
    }
    if (count == capacity) {
        if (capacity > UINT32_MAX / 2) fail(at, "memory handle table exhausted");
        uint32_t next = capacity ? capacity * 2 : 16;
        BufferSlot *updated = realloc(slots, (size_t)next * sizeof(BufferSlot));
        if (!updated) fail(at, "allocation failed");
        slots = updated;
        capacity = next;
    }
    slots[count] = (BufferSlot){ .generation = 1 };
    return ++count;
}

static void reserve_disk(FILE *disk, uint64_t size, const char *at) {
    if (size > INT64_MAX) fail(at, "cannot reserve tiered memory backing storage");
#ifdef _WIN32
    if (_chsize_s(_fileno(disk), size)) fail(at, "cannot reserve tiered memory backing storage");
#else
    if (ftruncate(fileno(disk), (off_t)size)) fail(at, "cannot reserve tiered memory backing storage");
#endif
}

PaperBuffer paper_buffer_new(PaperDomain *home, uint64_t size, const char *at) {
    if (!size) return 0;
    home = domain(home);
    uint32_t id = next_slot(at);
    BufferSlot *slot = &slots[id - 1];
    account(home, sizeof(BufferSlot), at);
    slot->home = home;
    slot->bytes = size;
    if (home->manager == PAPER_TIERED) {
        uint64_t end = add(home->file_end, size, at);
        reserve_disk(home->disk, end, at);
        slot->offset = home->file_end;
        home->file_end = end;
    } else {
        slot->data = physical_alloc(home, size, at);
    }
    home->logical = add(home->logical, size, at);
    home->live++;
    return ((uint64_t)slot->generation << 32) | id;
}

void paper_buffer_release(PaperBuffer handle, PaperDomain *home, const char *at) {
    if (!handle) return;
    BufferSlot *slot = lookup(handle, home, at);
    home = slot->home;
    if (home->manager == PAPER_TIERED) discard_pages(home, handle);
    else physical_free(home, slot->data, slot->bytes);
    home->resident -= sizeof(BufferSlot);
    home->logical -= slot->bytes;
    home->live--;
    slot->home = NULL;
    slot->data = NULL;
    if (slot->generation != UINT32_MAX) {
        slot->generation++;
        slot->next_free = free_slot;
        free_slot = (uint32_t)handle;
    }
}

static void buffer_access(PaperBuffer handle, PaperDomain *home, uint64_t offset,
                          void *target, const void *source, uint64_t size, const char *at) {
    BufferSlot *slot = range(handle, home, offset, size, at);
    if (!size) return;
    home = slot->home;
    if (home->manager != PAPER_TIERED) {
        if (source) memcpy(slot->data + offset, source, size);
        else memcpy(target, slot->data + offset, size);
        return;
    }
    while (size) {
        uint64_t start = offset / PAGE_BYTES * PAGE_BYTES;
        size_t page_bytes = slot->bytes - start < PAGE_BYTES ? slot->bytes - start : PAGE_BYTES;
        Page *page = page_for(home, handle, slot->offset + start, page_bytes, at);
        size_t in_page = offset - start;
        size_t count = page_bytes - in_page;
        if (count > size) count = size;
        if (source) {
            memcpy(page->data + in_page, source, count);
            source = (const unsigned char *)source + count;
            page->dirty = true;
        } else {
            memcpy(target, page->data + in_page, count);
            target = (unsigned char *)target + count;
        }
        offset += count;
        size -= count;
    }
}

void paper_buffer_read(PaperBuffer handle, PaperDomain *home, uint64_t offset, void *target, uint64_t size, const char *at) {
    buffer_access(handle, home, offset, target, NULL, size, at);
}

void paper_buffer_write(PaperBuffer handle, PaperDomain *home, uint64_t offset, const void *source, uint64_t size, const char *at) {
    buffer_access(handle, home, offset, NULL, source, size, at);
}

void *paper_buffer_direct(PaperBuffer handle, PaperDomain *home, uint64_t offset, uint64_t size, const char *at) {
    BufferSlot *slot = range(handle, home, offset, size, at);
    if (!slot || (slot->home->manager != PAPER_HEAP && slot->home->manager != PAPER_ARENA)) {
        fail(at, "memory manager does not provide direct access");
    }
    return slot->data + offset;
}

void paper_buffer_copy(PaperBuffer source, PaperDomain *source_home, PaperBuffer target,
                       PaperDomain *target_home, uint64_t size, const char *at) {
    BufferSlot *from = range(source, source_home, 0, size, at);
    BufferSlot *to = range(target, target_home, 0, size, at);
    if (!size || source == target) return;
    if (from->home->manager != PAPER_TIERED && to->home->manager != PAPER_TIERED) {
        memcpy(to->data, from->data, size);
        return;
    }

    unsigned char scratch[512];
    PaperDomain *meter = from->home->manager == PAPER_TIERED ? from->home : to->home;
    account(meter, sizeof(scratch), at);
    for (uint64_t offset = 0; offset < size;) {
        uint64_t count = size - offset < sizeof(scratch) ? size - offset : sizeof(scratch);
        paper_buffer_read(source, source_home, offset, scratch, count, at);
        paper_buffer_write(target, target_home, offset, scratch, count, at);
        offset += count;
    }
    meter->resident -= sizeof(scratch);
}

PaperSequence *paper_sequence_new(PaperDomain *home, uint64_t capacity, uint64_t stride, const char *at) {
    PaperSequence *sequence = paper_domain_alloc(home, sizeof(PaperSequence), at);
    sequence->capacity = capacity;
    sequence->buffer = paper_buffer_new(home, multiply(capacity, stride, at), at);
    return sequence;
}

uint64_t paper_sequence_push(PaperSequence *sequence, uint64_t stride, const char *at) {
    if (sequence->length == sequence->capacity) {
        uint64_t capacity = sequence->capacity ? multiply(sequence->capacity, 2, at) : 4;
        PaperDomain *home = paper_domain_of(sequence);
        PaperBuffer buffer = paper_buffer_new(home, multiply(capacity, stride, at), at);
        paper_buffer_copy(sequence->buffer, home, buffer, home, multiply(sequence->length, stride, at), at);
        paper_buffer_release(sequence->buffer, home, at);
        sequence->capacity = capacity;
        sequence->buffer = buffer;
    }
    return sequence->length++;
}

void paper_sequence_write(PaperSequence *sequence, FILE *stream, const char *at) {
    unsigned char scratch[512];
    PaperDomain *home = paper_domain_of(sequence);
    if (sequence->length) account(home, sizeof(scratch), at);
    for (uint64_t offset = 0; offset < sequence->length;) {
        uint64_t count = sequence->length - offset < sizeof(scratch) ? sequence->length - offset : sizeof(scratch);
        paper_buffer_read(sequence->buffer, home, offset, scratch, count, at);
        if (fwrite(scratch, 1, count, stream) != count) fail(at, "cannot write string to output stream");
        offset += count;
    }
    if (sequence->length) home->resident -= sizeof(scratch);
}

void paper_sequence_print(PaperSequence *sequence, const char *at) {
    paper_sequence_write(sequence, stdout, at);
    if (putchar('\n') == EOF) fail(at, "cannot write string to standard output");
}
