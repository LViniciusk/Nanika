#pragma once

#include <chrono>
#include <string>
#include <string_view>

namespace NanikaTracing {

#ifdef NANIKA_ENABLE_OTEL
void configure(const std::string& endpoint, double sample_ratio) noexcept;
void shutdown() noexcept;
void begin_request(std::string_view route, std::string_view method, std::string_view request_id) noexcept;
void end_request(int status, std::string_view provider) noexcept;
void record(std::string_view operation, std::string_view result,
            std::chrono::steady_clock::time_point start, int upstream_status) noexcept;
std::string trace_id();
std::string span_id();
#else
inline void configure(const std::string&, double) noexcept {}
inline void shutdown() noexcept {}
inline void begin_request(std::string_view, std::string_view, std::string_view) noexcept {}
inline void end_request(int, std::string_view) noexcept {}
inline void record(std::string_view, std::string_view, std::chrono::steady_clock::time_point, int) noexcept {}
inline std::string trace_id() { return {}; }
inline std::string span_id() { return {}; }
#endif

}  // namespace NanikaTracing
