#pragma once

#include <charconv>
#include <cstdint>
#include <string>
#include <string_view>

namespace nanika::http {

/**
 * Escritor JSON contíguo sem alocação de árvore DOM intermediária.
 */
class JsonBuffer {
public:
    explicit JsonBuffer(std::size_t reserve_bytes = 4096) {
        buf_.reserve(reserve_bytes);
    }

    void append_raw(std::string_view sv) {
        buf_.append(sv.data(), sv.size());
    }

    void append_char(char c) {
        buf_.push_back(c);
    }

    void append_key(std::string_view key) {
        append_string(key);
        buf_.push_back(':');
    }

    void append_string(std::string_view value) {
        buf_.push_back('"');
        const char* const data = value.data();
        const std::size_t len = value.size();
        std::size_t run_start = 0;
        for (std::size_t i = 0; i < len; ++i) {
            const unsigned char uc = static_cast<unsigned char>(data[i]);
            if (uc >= 0x20 && uc != '"' && uc != '\\') {
                continue;
            }
            if (i > run_start) {
                buf_.append(data + run_start, i - run_start);
            }
            switch (uc) {
                case '"':
                    buf_.append("\\\"", 2);
                    break;
                case '\\':
                    buf_.append("\\\\", 2);
                    break;
                case '\b':
                    buf_.append("\\b", 2);
                    break;
                case '\f':
                    buf_.append("\\f", 2);
                    break;
                case '\n':
                    buf_.append("\\n", 2);
                    break;
                case '\r':
                    buf_.append("\\r", 2);
                    break;
                case '\t':
                    buf_.append("\\t", 2);
                    break;
                default: {
                    static constexpr char HEX[] = "0123456789abcdef";
                    char esc[6] = {'\\', 'u', '0', '0', HEX[(uc >> 4) & 0xF], HEX[uc & 0xF]};
                    buf_.append(esc, 6);
                    break;
                }
            }
            run_start = i + 1;
        }
        if (len > run_start) {
            buf_.append(data + run_start, len - run_start);
        }
        buf_.push_back('"');
    }

    void append_int(int64_t value) {
        char tmp[32];
        const auto [ptr, ec] = std::to_chars(tmp, tmp + sizeof(tmp), value);
        if (ec == std::errc()) {
            buf_.append(tmp, static_cast<std::size_t>(ptr - tmp));
        }
    }

    void append_uint(uint64_t value) {
        char tmp[32];
        const auto [ptr, ec] = std::to_chars(tmp, tmp + sizeof(tmp), value);
        if (ec == std::errc()) {
            buf_.append(tmp, static_cast<std::size_t>(ptr - tmp));
        }
    }

    void append_bool(bool value) {
        if (value) {
            buf_.append("true", 4);
        } else {
            buf_.append("false", 5);
        }
    }

    void append_null() {
        buf_.append("null", 4);
    }

    std::string take() {
        return std::move(buf_);
    }

    const std::string& str() const {
        return buf_;
    }

private:
    std::string buf_;
};

}  // namespace nanika::http
