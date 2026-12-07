#pragma once

#include <chrono>
#include <string>
#include <string_view>

namespace NanikaTelemetry {

using Clock = std::chrono::steady_clock;

void configure(bool enabled, bool request_logs, bool browser = false);
bool browser_enabled() noexcept;
bool enabled() noexcept;

void begin_request() noexcept;
void end_request(std::string_view route, std::string_view method, int status,
                 Clock::time_point start, std::string_view request_id, std::string_view file_access_view) noexcept;
void set_request_id(std::string_view request_id) noexcept;
void set_file_provider(std::string_view provider) noexcept;

// Operation and result values come from fixed application vocabulary.
void observe(std::string_view operation, std::string_view result,
             Clock::time_point start, int upstream_status = 0, bool log_event = false) noexcept;

bool observe_browser(std::string_view signal, std::string_view view,
                     std::string_view outcome, double milliseconds) noexcept;

std::string prometheus_metrics();

}  // namespace NanikaTelemetry
