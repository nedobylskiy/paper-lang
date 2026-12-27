#ifndef PAPER_MEMORY_H
#define PAPER_MEMORY_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define PAPER_MEMORY_ABI 1u

typedef struct PaperDomain PaperDomain;
typedef uint64_t PaperBuffer;

enum PaperManager { PAPER_HEAP, PAPER_ARENA, PAPER_OPAQUE, PAPER_TIERED };
enum PaperCounter {
    PAPER_RESIDENT, PAPER_PEAK, PAPER_LOGICAL, PAPER_FAULTS, PAPER_EVICTIONS,
    PAPER_READ_BYTES, PAPER_WRITE_BYTES, PAPER_BUDGET
};

PaperDomain *paper_domain_open(uint32_t abi, uint32_t manager, uint64_t budget, bool exportable, const char *at);
void paper_domain_close(PaperDomain *domain, const char *at);
uint64_t paper_domain_counter(PaperDomain *domain, uint32_t counter, const char *at);
PaperDomain *paper_domain_of(void *object);
void paper_domain_require(void *object, PaperDomain *expected, const char *at);
void paper_domain_export(void *object, PaperDomain *destination, const char *at);
void *paper_domain_alloc(PaperDomain *domain, uint64_t size, const char *at);
void paper_domain_free(void *object);

PaperBuffer paper_buffer_new(PaperDomain *domain, uint64_t size, const char *at);
void paper_buffer_release(PaperBuffer handle, PaperDomain *domain, const char *at);
void paper_buffer_read(PaperBuffer handle, PaperDomain *domain, uint64_t offset, void *target, uint64_t size, const char *at);
void paper_buffer_write(PaperBuffer handle, PaperDomain *domain, uint64_t offset, const void *source, uint64_t size, const char *at);
void *paper_buffer_direct(PaperBuffer handle, PaperDomain *domain, uint64_t offset, uint64_t size, const char *at);
void paper_buffer_copy(PaperBuffer source, PaperDomain *source_domain,
                       PaperBuffer target, PaperDomain *target_domain, uint64_t size, const char *at);

typedef struct {
    uint64_t length;
    uint64_t capacity;
    PaperBuffer buffer;
} PaperSequence;

PaperSequence *paper_sequence_new(PaperDomain *domain, uint64_t capacity, uint64_t stride, const char *at);
uint64_t paper_sequence_push(PaperSequence *sequence, uint64_t stride, const char *at);
void paper_sequence_write(PaperSequence *sequence, FILE *stream, const char *at);
void paper_sequence_print(PaperSequence *sequence, const char *at);

#endif
