#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef void (*Drop)(void *);
typedef int (*Step)(void *, int);

typedef struct Task {
    struct Task *previous, *next;
    void *frame, *result;
    size_t result_size;
    Step step;
    Drop drop_result;
    int queued, done;
} Task;

typedef struct {
    size_t refs, capacity, stride, head, count;
    int closed;
    Drop drop_message;
    unsigned char *data;
} Channel;

static Task *first, *last;
static size_t queued, generation;
static const char *closed_receive;

static void *allocate(size_t count, size_t size, const char *site) {
    void *pointer = calloc(count, size);
    if (!pointer) {
        fprintf(stderr, "%s: runtime error: async allocation failed\n", site);
        exit(1);
    }
    return pointer;
}

static void enqueue(Task *task) {
    task->previous = last;
    task->next = NULL;
    if (last) last->next = task;
    else first = task;
    last = task;
    task->queued = 1;
    queued++;
}

static void unlink_task(Task *task) {
    if (!task->queued) return;
    if (task->previous) task->previous->next = task->next;
    else first = task->next;
    if (task->next) task->next->previous = task->previous;
    else last = task->previous;
    task->queued = 0;
    queued--;
}

Task *paper_task_start(size_t frame_size, size_t result_offset, size_t result_size,
                      Step step, Drop drop_result, const char *site) {
    Task *task = allocate(1, sizeof(*task), site);
    task->frame = allocate(1, frame_size, site);
    task->result = (unsigned char *)task->frame + result_offset;
    task->result_size = result_size;
    task->step = step;
    task->drop_result = drop_result;
    enqueue(task);
    generation++;
    return task;
}

void *paper_task_frame(Task *task) {
    return task->frame;
}

void paper_task_drop(Task *task) {
    if (!task) return;
    unlink_task(task);
    if (!task->done) {
        generation++;
        task->step(task->frame, 1);
    }
    else if (task->drop_result) task->drop_result(task->result);
    free(task->frame);
    free(task);
}

int paper_task_take(Task **owner, void *result) {
    Task *task = *owner;
    if (!task->done) return 0;
    if (task->result_size) memcpy(result, task->result, task->result_size);
    task->drop_result = NULL;
    *owner = NULL;
    paper_task_drop(task);
    return 1;
}

int paper_task_run(Task *root, void *result, const char *site) {
    size_t idle = 0;
    // Poll in FIFO order. Retrying a blocked task does not count as progress.
    while (!root->done && !closed_receive && first && idle < queued) {
        Task *task = first;
        unlink_task(task);
        size_t before = generation;
        int status = task->step(task->frame, 0);
        if (status == 1) task->done = 1;
        else enqueue(task);
        idle = status || generation != before ? 0 : idle + 1;
    }
    if (!root->done) {
        if (closed_receive) fprintf(stderr, "%s: runtime error: receive on a closed, empty channel\n", closed_receive);
        else fprintf(stderr, "%s: runtime error: async deadlock\n", site);
        paper_task_drop(root);
        return 1;
    }
    paper_task_take(&root, result);
    return 0;
}

Channel *paper_channel_new(size_t capacity, size_t stride, Drop drop_message, const char *site) {
    if (!capacity || (stride && capacity > SIZE_MAX / stride)) {
        fprintf(stderr, "%s: runtime error: invalid channel capacity\n", site);
        exit(1);
    }
    Channel *channel = allocate(1, sizeof(*channel), site);
    channel->data = stride ? allocate(capacity, stride, site) : NULL;
    channel->capacity = capacity;
    channel->stride = stride;
    channel->drop_message = drop_message;
    channel->refs = 1;
    return channel;
}

void paper_channel_retain(Channel *channel) {
    channel->refs++;
}

void paper_channel_close(Channel *channel) {
    if (channel->closed) return;
    channel->closed = 1;
    generation++;
}

static void advance(Channel *channel) {
    if (++channel->head == channel->capacity) channel->head = 0;
    channel->count--;
}

void paper_channel_release(Channel *channel) {
    if (!channel || --channel->refs) return;
    while (channel->drop_message && channel->count) {
        channel->drop_message(channel->data + channel->head * channel->stride);
        advance(channel);
    }
    free(channel->data);
    free(channel);
}

int paper_channel_send(Channel *channel, void *message) {
    if (channel->closed) {
        if (channel->drop_message) channel->drop_message(message);
        return 2;
    }
    if (channel->count == channel->capacity) return 0;
    size_t remaining = channel->capacity - channel->head;
    size_t tail = channel->count < remaining ? channel->head + channel->count : channel->count - remaining;
    if (channel->stride) {
        memcpy(channel->data + tail * channel->stride, message, channel->stride);
        memset(message, 0, channel->stride);
    }
    channel->count++;
    generation++;
    return 1;
}

int paper_channel_receive(Channel *channel, void *result, const char *site) {
    if (!channel->count) {
        if (channel->closed) closed_receive = site;
        return 0;
    }
    if (channel->stride) memcpy(result, channel->data + channel->head * channel->stride, channel->stride);
    advance(channel);
    generation++;
    return 1;
}
