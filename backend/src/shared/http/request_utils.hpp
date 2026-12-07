#pragma once

#include "crow_all.h"

#include <charconv>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>

namespace nanika::http {

inline void apply_sensitive_response_headers(crow::response& response) {
    response.set_header("Cache-Control", "no-store");
    response.set_header("Pragma", "no-cache");
}

inline std::optional<uint64_t> parse_uint64_strict(std::string_view value) {
    if (value.empty()) return std::nullopt;
    uint64_t parsed = 0;
    const auto result = std::from_chars(value.data(), value.data() + value.size(), parsed, 10);
    if (result.ec != std::errc{} || result.ptr != value.data() + value.size()) return std::nullopt;
    return parsed;
}

inline crow::response range_not_satisfiable(uint64_t total) {
    crow::response response(416);
    response.set_header("Content-Range", "bytes */" + std::to_string(total));
    response.set_header("Accept-Ranges", "bytes");
    response.set_header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges");
    return response;
}

inline bool valid_encrypted_share_name(const std::string& value) {
    return !value.empty() && value.size() <= 64 * 1024 && value.find('\0') == std::string::npos;
}

}  // namespace nanika::http
