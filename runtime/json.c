#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include "memory.h"

#include <inttypes.h>
#include <locale.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

enum { JSON_NULL, JSON_BOOLEAN, JSON_NUMBER, JSON_STRING, JSON_ARRAY, JSON_OBJECT };
enum { JSON_MAX_DEPTH = 128, JSON_CHUNK = 512 };

typedef struct { PaperSequence *text; } JsonValue;

typedef struct {
    JsonValue *value;
    PaperSequence *message;
    uint64_t offset, line, column;
    bool ok;
} JsonParseResult;

typedef struct {
    PaperSequence *text;
    PaperDomain *home;
    const char *at;
    uint64_t position, cache_start, cached;
    unsigned char cache[JSON_CHUNK];
} Input;

typedef struct {
    PaperSequence *text;
    PaperDomain *home;
    const char *at;
    uint64_t size, buffered;
    unsigned char buffer[JSON_CHUNK];
} Output;

typedef struct {
    Input input;
    Output *compact;
    const char *error;
    uint64_t error_at;
} Parser;

typedef struct {
    void (*write)(void *, unsigned char);
    void *context;
} Sink;

static void fail(const char *at, const char *message) {
    fprintf(stderr, "%s: runtime error: %s\n", at, message);
    exit(1);
}

static Input input_for(PaperSequence *text, const char *at) {
    return (Input){ .text = text, .home = paper_domain_of(text), .at = at };
}

static int peek(Input *in) {
    if (in->position >= in->text->length) return -1;
    if (in->position < in->cache_start || in->position - in->cache_start >= in->cached) {
        in->cache_start = in->position / JSON_CHUNK * JSON_CHUNK;
        uint64_t remaining = in->text->length - in->cache_start;
        in->cached = remaining < JSON_CHUNK ? remaining : JSON_CHUNK;
        paper_buffer_read(in->text->buffer, in->home, in->cache_start, in->cache, in->cached, in->at);
    }
    return in->cache[in->position - in->cache_start];
}

static void flush(Output *out) {
    if (!out->buffered) return;
    paper_buffer_write(out->text->buffer, out->home, out->size - out->buffered, out->buffer, out->buffered, out->at);
    out->buffered = 0;
}

static void output_byte(void *context, unsigned char byte) {
    Output *out = context;
    if (out->size == UINT64_MAX) fail(out->at, "JSON output is too large");
    out->size++;
    if (out->text) {
        out->buffer[out->buffered++] = byte;
        if (out->buffered == JSON_CHUNK) flush(out);
    }
}

static void output_bytes(Output *out, const char *text, size_t length) {
    for (size_t i = 0; i < length; i++) output_byte(out, (unsigned char)text[i]);
}

static void output_slice(Output *out, Input *in, uint64_t start, uint64_t end) {
    if (!out->text) {
        if (end - start > UINT64_MAX - out->size) fail(out->at, "JSON output is too large");
        out->size += end - start;
        return;
    }
    in->position = start;
    while (in->position < end) {
        int byte = peek(in);
        output_byte(out, (unsigned char)byte);
        in->position++;
    }
}

static void start_output(Output *out, PaperDomain *home, uint64_t capacity, const char *at) {
    *out = (Output){ .text = paper_sequence_new(home, capacity, 1, at), .home = home, .at = at };
}

static PaperSequence *finish_output(Output *out) {
    flush(out);
    out->text->length = out->size;
    return out->text;
}

static PaperSequence *literal(PaperDomain *home, const char *text, const char *at) {
    size_t size = strlen(text);
    PaperSequence *result = paper_sequence_new(home, size, 1, at);
    result->length = size;
    if (size) paper_buffer_write(result->buffer, home, 0, text, size, at);
    return result;
}

static JsonValue *json_value(PaperDomain *home, PaperSequence *text, const char *at) {
    JsonValue *result = paper_domain_alloc(home, sizeof(*result), at);
    result->text = text;
    return result;
}

static bool reject_at(Parser *parser, uint64_t offset, const char *message) {
    parser->error_at = offset;
    parser->error = message;
    return false;
}

static bool reject(Parser *parser, const char *message) {
    return reject_at(parser, parser->input.position, message);
}

static int take(Parser *parser) {
    int byte = peek(&parser->input);
    if (byte < 0) return byte;
    parser->input.position++;
    if (parser->compact) output_byte(parser->compact, (unsigned char)byte);
    return byte;
}

static bool accept(Parser *parser, int wanted) {
    if (peek(&parser->input) != wanted) return false;
    take(parser);
    return true;
}

static void whitespace(Parser *parser) {
    for (;;) {
        int c = peek(&parser->input);
        if (c != ' ' && c != '\t' && c != '\r' && c != '\n') return;
        parser->input.position++;
    }
}

static bool digit(int c) {
    return c >= '0' && c <= '9';
}

static int hex_digit(int c) {
    if (digit(c)) return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static bool hex4(Parser *parser, uint32_t *value) {
    *value = 0;
    for (unsigned i = 0; i < 4; i++) {
        int digit_value = hex_digit(peek(&parser->input));
        if (digit_value < 0) return reject(parser, "expected four hexadecimal digits in Unicode escape");
        take(parser);
        *value = *value * 16 + (uint32_t)digit_value;
    }
    return true;
}

static bool unicode_escape(Parser *parser, uint32_t *value) {
    uint64_t start = parser->input.position;
    if (!hex4(parser, value)) return false;
    if (*value >= 0xDC00 && *value <= 0xDFFF) return reject_at(parser, start, "unpaired low surrogate");
    if (*value < 0xD800 || *value > 0xDBFF) return true;
    if (!accept(parser, '\\') || !accept(parser, 'u')) return reject(parser, "expected a low surrogate escape");
    uint32_t low;
    uint64_t low_at = parser->input.position;
    if (!hex4(parser, &low)) return false;
    if (low < 0xDC00 || low > 0xDFFF) return reject_at(parser, low_at, "expected a low surrogate");
    *value = 0x10000 + ((*value - 0xD800) << 10) + (low - 0xDC00);
    return true;
}

static bool raw_utf8(Parser *parser, uint32_t *value) {
    uint64_t start = parser->input.position;
    uint32_t lead = (uint32_t)take(parser);
    unsigned extra;
    uint32_t minimum;
    if (lead < 0x80) {
        *value = lead;
        return true;
    }
    if (lead >= 0xC2 && lead <= 0xDF) {
        extra = 1;
        minimum = 0x80;
        *value = lead & 0x1F;
    } else if (lead >= 0xE0 && lead <= 0xEF) {
        extra = 2;
        minimum = 0x800;
        *value = lead & 0x0F;
    } else if (lead >= 0xF0 && lead <= 0xF4) {
        extra = 3;
        minimum = 0x10000;
        *value = lead & 7;
    } else {
        return reject_at(parser, start, "invalid UTF-8 byte in string");
    }
    for (unsigned i = 0; i < extra; i++) {
        int c = peek(&parser->input);
        if (c < 0x80 || c > 0xBF) return reject(parser, "expected a UTF-8 continuation byte");
        take(parser);
        *value = (*value << 6) | ((uint32_t)c & 0x3F);
    }
    if (*value < minimum || *value > 0x10FFFF || (*value >= 0xD800 && *value <= 0xDFFF)) {
        return reject_at(parser, start, "invalid Unicode scalar in string");
    }
    return true;
}

static void write_utf8(const Sink *sink, uint32_t value) {
    if (!sink) return;
    unsigned tail = value <= 0x7F ? 0 : value <= 0x7FF ? 1 : value <= 0xFFFF ? 2 : 3;
    const unsigned lead[] = { 0, 0xC0, 0xE0, 0xF0 };
    sink->write(sink->context, (unsigned char)(lead[tail] | (value >> (6 * tail))));
    while (tail) {
        tail--;
        sink->write(sink->context, (unsigned char)(0x80 | ((value >> (6 * tail)) & 0x3F)));
    }
}

static bool string(Parser *parser, const Sink *decoded) {
    if (!accept(parser, '"')) return reject(parser, "expected a quoted JSON string");
    for (;;) {
        int c = peek(&parser->input);
        if (c < 0) return reject(parser, "unterminated string");
        if (c == '"') {
            take(parser);
            return true;
        }
        uint32_t value;
        if (accept(parser, '\\')) {
            uint64_t start = parser->input.position;
            switch (take(parser)) {
                case '"': value = '"'; break;
                case '\\': value = '\\'; break;
                case '/': value = '/'; break;
                case 'b': value = '\b'; break;
                case 'f': value = '\f'; break;
                case 'n': value = '\n'; break;
                case 'r': value = '\r'; break;
                case 't': value = '\t'; break;
                case 'u':
                    if (!unicode_escape(parser, &value)) return false;
                    break;
                default: return reject_at(parser, start, "invalid escape in string");
            }
        } else {
            if (c < 0x20) return reject(parser, "unescaped control character in string");
            if (!raw_utf8(parser, &value)) return false;
        }
        write_utf8(decoded, value);
    }
}

static void digits(Parser *parser) {
    while (digit(peek(&parser->input))) take(parser);
}

static bool number(Parser *parser) {
    accept(parser, '-');
    if (accept(parser, '0')) {
        if (digit(peek(&parser->input))) return reject(parser, "leading zero in number");
    } else {
        if (!digit(peek(&parser->input))) return reject(parser, "expected a digit");
        digits(parser);
    }
    if (accept(parser, '.')) {
        if (!digit(peek(&parser->input))) return reject(parser, "expected a fraction digit");
        digits(parser);
    }
    if (accept(parser, 'e') || accept(parser, 'E')) {
        if (!accept(parser, '+')) accept(parser, '-');
        if (!digit(peek(&parser->input))) return reject(parser, "expected an exponent digit");
        digits(parser);
    }
    return true;
}

static bool keyword(Parser *parser, const char *word) {
    for (; *word; word++) {
        if (!accept(parser, *word)) return reject(parser, "invalid JSON literal");
    }
    return true;
}

static bool value(Parser *parser, unsigned depth);

static bool collection(Parser *parser, unsigned depth, bool object) {
    if (depth == JSON_MAX_DEPTH) return reject(parser, "JSON nesting exceeds 128 levels");
    take(parser);
    whitespace(parser);
    int end = object ? '}' : ']';
    if (accept(parser, end)) return true;
    for (;;) {
        if (object) {
            if (!string(parser, NULL)) return false;
            whitespace(parser);
            if (!accept(parser, ':')) return reject(parser, "expected ':' after object key");
        }
        if (!value(parser, depth + 1)) return false;
        whitespace(parser);
        if (accept(parser, end)) return true;
        if (!accept(parser, ',')) return reject(parser, object ? "expected ',' or '}'" : "expected ',' or ']'");
        whitespace(parser);
    }
}

static bool value(Parser *parser, unsigned depth) {
    whitespace(parser);
    int c = peek(&parser->input);
    switch (c) {
        case '{': return collection(parser, depth, true);
        case '[': return collection(parser, depth, false);
        case '"': return string(parser, NULL);
        case 'n': return keyword(parser, "null");
        case 't': return keyword(parser, "true");
        case 'f': return keyword(parser, "false");
        default:
            if (c == '-' || digit(c)) return number(parser);
            return reject(parser, "expected a JSON value");
    }
}

static bool document(Parser *parser) {
    if (!value(parser, 0)) return false;
    whitespace(parser);
    if (peek(&parser->input) >= 0) return reject(parser, "unexpected text after JSON value");
    return true;
}

static PaperSequence *null_text(PaperDomain *home, const char *at) {
    return literal(home, "null", at);
}

JsonParseResult *paper_json_parse(PaperSequence *source, PaperDomain *home, const char *at) {
    Output out = { .at = at };
    Parser parser = { .input = input_for(source, at), .compact = &out };
    bool ok = document(&parser);
    JsonParseResult *result = paper_domain_alloc(home, sizeof(*result), at);
    *result = (JsonParseResult){ .ok = ok };
    if (ok) {
        paper_domain_export(source, home, at);
        start_output(&out, home, out.size, at);
        parser.input.position = 0;
        if (!document(&parser)) fail(at, "JSON input changed during parsing");
        result->value = json_value(home, finish_output(&out), at);
        result->message = literal(home, "", at);
    } else {
        result->value = json_value(home, null_text(home, at), at);
        result->message = literal(home, parser.error, at);
        result->offset = parser.error_at;
        result->line = result->column = 1;
        parser.input.position = 0;
        int previous = 0;
        while (parser.input.position < parser.error_at) {
            int c = peek(&parser.input);
            parser.input.position++;
            if (c == '\r' || c == '\n') {
                if (c != '\n' || previous != '\r') result->line++;
                result->column = 1;
            } else {
                result->column++;
            }
            previous = c;
        }
    }
    return result;
}

typedef struct { uint64_t start, size; } Slice;

static PaperSequence *copy_slice(PaperSequence *text, Slice slice, PaperDomain *home, const char *at) {
    paper_domain_export(text, home, at);
    Output out;
    start_output(&out, home, slice.size, at);
    Input in = input_for(text, at);
    output_slice(&out, &in, slice.start, slice.start + slice.size);
    return finish_output(&out);
}

int32_t paper_json_kind(JsonValue *json, const char *at) {
    Input in = input_for(json->text, at);
    switch (peek(&in)) {
        case 'n': return JSON_NULL;
        case 't': case 'f': return JSON_BOOLEAN;
        case '"': return JSON_STRING;
        case '[': return JSON_ARRAY;
        case '{': return JSON_OBJECT;
        default: return JSON_NUMBER;
    }
}

typedef struct {
    Input key;
    bool same;
} KeyMatch;

static void match_byte(void *context, unsigned char byte) {
    KeyMatch *match = context;
    if (match->same && peek(&match->key) == byte) match->key.position++;
    else match->same = false;
}

static Slice lookup(JsonValue *json, PaperSequence *key, const char *at) {
    Parser parser = { .input = input_for(json->text, at) };
    if (!accept(&parser, '{')) fail(at, "expected a JSON object");
    Slice found = {0};
    if (accept(&parser, '}')) return found;
    KeyMatch match = { .key = input_for(key, at) };
    Sink sink = { match_byte, &match };
    do {
        match.key.position = 0;
        match.same = true;
        if (!string(&parser, &sink) || !accept(&parser, ':')) fail(at, "invalid internal JSON object");
        uint64_t start = parser.input.position;
        if (!value(&parser, 1)) fail(at, "invalid internal JSON value");
        if (match.same && match.key.position == key->length) {
            found = (Slice){ start, parser.input.position - start };
        }
    } while (accept(&parser, ','));
    return found;
}

JsonValue *paper_json_get(JsonValue *json, PaperSequence *key, PaperDomain *home, const char *at) {
    Slice found = lookup(json, key, at);
    return json_value(home, found.size ? copy_slice(json->text, found, home, at) : null_text(home, at), at);
}

int32_t paper_json_has(JsonValue *json, PaperSequence *key, const char *at) {
    return lookup(json, key, at).size != 0;
}

static uint64_t scan_array(JsonValue *json, uint64_t index, Slice *found, const char *at) {
    Parser parser = { .input = input_for(json->text, at) };
    if (!accept(&parser, '[')) fail(at, "expected a JSON array");
    if (accept(&parser, ']')) return 0;
    uint64_t count = 0;
    do {
        uint64_t start = parser.input.position;
        if (!value(&parser, 1)) fail(at, "invalid internal JSON array");
        if (found && count == index) {
            *found = (Slice){ start, parser.input.position - start };
            return 0;
        }
        count++;
    } while (accept(&parser, ','));
    return count;
}

JsonValue *paper_json_at(JsonValue *json, uint64_t index, PaperDomain *home, const char *at) {
    Slice found = {0};
    scan_array(json, index, &found, at);
    return json_value(home, found.size ? copy_slice(json->text, found, home, at) : null_text(home, at), at);
}

uint64_t paper_json_length(JsonValue *json, const char *at) {
    return scan_array(json, 0, NULL, at);
}

PaperSequence *paper_json_as_string(JsonValue *json, PaperDomain *home, const char *at) {
    Parser parser = { .input = input_for(json->text, at) };
    if (peek(&parser.input) != '"') fail(at, "expected a JSON string");
    paper_domain_export(json->text, home, at);
    Output out = { .at = at };
    Sink sink = { output_byte, &out };
    if (!string(&parser, &sink)) fail(at, "invalid internal JSON string");
    start_output(&out, home, out.size, at);
    parser.input.position = 0;
    if (!string(&parser, &sink)) fail(at, "invalid internal JSON string");
    return finish_output(&out);
}

int32_t paper_json_as_bool(JsonValue *json, const char *at) {
    Input in = input_for(json->text, at);
    int c = peek(&in);
    if (c != 't' && c != 'f') fail(at, "expected a JSON Boolean");
    return c == 't';
}

PaperSequence *paper_json_number_text(JsonValue *json, PaperDomain *home, const char *at) {
    if (paper_json_kind(json, at) != JSON_NUMBER) fail(at, "expected a JSON number");
    return copy_slice(json->text, (Slice){0, json->text->length}, home, at);
}

enum ShapeKind {
    SHAPE_BOOL, SHAPE_SIGNED, SHAPE_UNSIGNED, SHAPE_FLOAT, SHAPE_STRING, SHAPE_VALUE,
    SHAPE_RECORD, SHAPE_ARRAY, SHAPE_DYNAMIC
};

typedef struct Shape Shape;

typedef struct {
    const char *name;
    uint64_t offset;
    const Shape *shape;
} Field;

struct Shape {
    uint32_t kind, bits;
    uint64_t count, stride;
    const void *detail;
};

typedef struct {
    const unsigned char *direct;
    PaperBuffer buffer;
    PaperDomain *home;
    uint64_t offset;
} View;

#ifdef _WIN32
typedef _locale_t NumericLocale;
#else
typedef locale_t NumericLocale;
#endif

typedef struct {
    Output *out;
    PaperDomain *home;
    const char *at;
    NumericLocale locale;
} Encoder;

static void read(View view, void *target, uint64_t size, const char *at) {
    if (view.direct) memcpy(target, view.direct + view.offset, size);
    else paper_buffer_read(view.buffer, view.home, view.offset, target, size, at);
}

static void escape_byte(Output *out, unsigned char c) {
    const char hex[] = "0123456789abcdef";
    switch (c) {
        case '"': output_bytes(out, "\\\"", 2); return;
        case '\\': output_bytes(out, "\\\\", 2); return;
        case '\b': output_bytes(out, "\\b", 2); return;
        case '\f': output_bytes(out, "\\f", 2); return;
        case '\n': output_bytes(out, "\\n", 2); return;
        case '\r': output_bytes(out, "\\r", 2); return;
        case '\t': output_bytes(out, "\\t", 2); return;
    }
    if (c < 0x20) {
        char escape[] = { '\\', 'u', '0', '0', hex[c >> 4], hex[c & 0xF] };
        output_bytes(out, escape, sizeof(escape));
    } else {
        output_byte(out, c);
    }
}

static void write_string(Encoder *encoder, PaperSequence *text) {
    paper_domain_export(text, encoder->home, encoder->at);
    Input in = input_for(text, encoder->at);
    output_byte(encoder->out, '"');
    for (; in.position < text->length; in.position++) escape_byte(encoder->out, (unsigned char)peek(&in));
    output_byte(encoder->out, '"');
}

static int format_float(Encoder *encoder, char *buffer, size_t size, double value, int digits) {
#ifdef _WIN32
    if (!encoder->locale) encoder->locale = _create_locale(LC_NUMERIC, "C");
    if (!encoder->locale) fail(encoder->at, "cannot initialize JSON numeric locale");
    return _snprintf_l(buffer, size, "%.*g", encoder->locale, digits, value);
#else
    if (!encoder->locale) encoder->locale = newlocale(LC_NUMERIC_MASK, "C", NULL);
    if (!encoder->locale) fail(encoder->at, "cannot initialize JSON numeric locale");
    locale_t previous = uselocale(encoder->locale);
    if (!previous) fail(encoder->at, "cannot select JSON numeric locale");
    int count = snprintf(buffer, size, "%.*g", digits, value);
    uselocale(previous);
    return count;
#endif
}

static void write_number(Encoder *encoder, const Shape *shape, View view) {
    char text[64];
    int length;
    if (shape->kind == SHAPE_FLOAT) {
        double real;
        if (shape->bits == 32) {
            float narrow;
            read(view, &narrow, sizeof(narrow), encoder->at);
            real = narrow;
        } else {
            read(view, &real, sizeof(real), encoder->at);
        }
        if (!isfinite(real)) {
            output_bytes(encoder->out, "null", 4);
            return;
        }
        length = format_float(encoder, text, sizeof(text), real, shape->bits == 32 ? 9 : 17);
    } else {
        // Both compiler targets store integer scalars in little-endian order.
        uint64_t bits = 0;
        read(view, &bits, shape->bits / 8, encoder->at);
        if (shape->kind == SHAPE_UNSIGNED) {
            length = snprintf(text, sizeof(text), "%" PRIu64, bits);
        } else {
            uint64_t sign = UINT64_C(1) << (shape->bits - 1);
            int64_t integer = (int64_t)((bits ^ sign) - sign);
            length = snprintf(text, sizeof(text), "%" PRId64, integer);
        }
    }
    if (length < 0 || (size_t)length >= sizeof(text)) fail(encoder->at, "cannot format JSON number");
    output_bytes(encoder->out, text, (size_t)length);
}

static void encode(Encoder *encoder, const Shape *shape, View view, unsigned depth) {
    Output *out = encoder->out;
    if (shape->kind == SHAPE_BOOL) {
        unsigned char bit;
        read(view, &bit, 1, encoder->at);
        if (bit & 1) output_bytes(out, "true", 4);
        else output_bytes(out, "false", 5);
    } else if (shape->kind == SHAPE_SIGNED || shape->kind == SHAPE_UNSIGNED || shape->kind == SHAPE_FLOAT) {
        write_number(encoder, shape, view);
    } else if (shape->kind == SHAPE_STRING) {
        PaperSequence *text;
        read(view, &text, sizeof(text), encoder->at);
        write_string(encoder, text);
    } else if (shape->kind == SHAPE_VALUE) {
        JsonValue *json;
        read(view, &json, sizeof(json), encoder->at);
        paper_domain_export(json->text, encoder->home, encoder->at);
        Input in = input_for(json->text, encoder->at);
        if (depth && !out->text) {
            Parser parser = { .input = in };
            if (!value(&parser, depth)) fail(encoder->at, parser.error);
        }
        output_slice(out, &in, 0, json->text->length);
    } else if (shape->kind == SHAPE_RECORD) {
        if (depth == JSON_MAX_DEPTH) fail(encoder->at, "JSON nesting exceeds 128 levels");
        const Field *fields = shape->detail;
        output_byte(out, '{');
        for (uint64_t i = 0; i < shape->count; i++) {
            if (i) output_byte(out, ',');
            output_byte(out, '"');
            output_bytes(out, fields[i].name, strlen(fields[i].name));
            output_bytes(out, "\":", 2);
            View field = view;
            field.offset += fields[i].offset;
            encode(encoder, fields[i].shape, field, depth + 1);
        }
        output_byte(out, '}');
    } else {
        if (depth == JSON_MAX_DEPTH) fail(encoder->at, "JSON nesting exceeds 128 levels");
        uint64_t count = shape->count;
        if (shape->kind == SHAPE_DYNAMIC) {
            PaperSequence *sequence;
            read(view, &sequence, sizeof(sequence), encoder->at);
            paper_domain_export(sequence, encoder->home, encoder->at);
            count = sequence->length;
            view = (View){ .buffer = sequence->buffer, .home = paper_domain_of(sequence) };
        }
        output_byte(out, '[');
        for (uint64_t i = 0; i < count; i++) {
            if (i) output_byte(out, ',');
            View element = view;
            element.offset += i * shape->stride;
            encode(encoder, shape->detail, element, depth + 1);
        }
        output_byte(out, ']');
    }
}

PaperSequence *paper_json_stringify(const void *source, const Shape *shape, PaperDomain *home, const char *at) {
    Output out = { .at = at };
    Encoder encoder = { .out = &out, .home = home, .at = at };
    View view = { .direct = source };
    encode(&encoder, shape, view, 0);
    start_output(&out, home, out.size, at);
    encode(&encoder, shape, view, 0);
    if (encoder.locale) {
#ifdef _WIN32
        _free_locale(encoder.locale);
#else
        freelocale(encoder.locale);
#endif
    }
    return finish_output(&out);
}
