#include "observability/Telemetry.hpp"
#include "observability/Tracing.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <cmath>
#include <iostream>
#include <fstream>
#ifdef __linux__
#include <dirent.h>
#endif
#include <locale>
#include <map>
#include <mutex>
#include <sstream>
#include <tuple>
#include <nlohmann/json.hpp>

namespace NanikaTelemetry {
namespace {

constexpr std::array<double, 13> bounds{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
                                        0.5, 1, 2.5, 5, 10, 30};

struct Duration {
    std::array<uint64_t, bounds.size()> buckets{};
    uint64_t count = 0;
    double sum = 0;

    void record(double seconds) {
        const auto bucket = std::lower_bound(bounds.begin(), bounds.end(), seconds);
        if (bucket != bounds.end()) ++buckets[bucket - bounds.begin()];
        ++count;
        sum += seconds;
    }
};

struct Metrics {
    std::map<std::tuple<std::string, std::string, int>, uint64_t> requests;
    std::map<std::pair<std::string, std::string>, Duration> request_duration;
    std::map<std::pair<std::string, std::string>, Duration> operations;
    std::map<std::tuple<std::string, std::string, std::string>, Duration> file_access;
    std::map<std::tuple<std::string, std::string, std::string>, Duration> browser;
};

std::mutex metrics_mutex;
std::mutex log_mutex;
Metrics metrics;
std::atomic<bool> collecting{false};
std::atomic<bool> logging{false};
std::atomic<bool> browser_collection{false};
std::atomic<uint64_t> in_flight{0};
thread_local std::string_view current_request_id;
thread_local std::string_view current_file_provider = "unknown";

double elapsed(Clock::time_point start) {
    return std::chrono::duration<double>(Clock::now() - start).count();
}

void write_log(nlohmann::json fields) {
    if (!logging.load(std::memory_order_relaxed)) return;
    fields["timestamp_ms"] = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    if (!current_request_id.empty()) fields["request_id"] = current_request_id;
    if (const auto trace = NanikaTracing::trace_id(); !trace.empty()) {
        fields["trace_id"] = trace;
        fields["span_id"] = NanikaTracing::span_id();
    }
    const auto line = fields.dump() + '\n';
    std::lock_guard lock(log_mutex);
    std::clog << line;
}

void write_process_metrics(std::ostream& out) {
#ifdef __linux__
    std::ifstream status("/proc/self/status");
    for (std::string line; std::getline(status, line);) {
        if (line.compare(0, 6, "VmRSS:") != 0) continue;
        std::istringstream value(line.substr(6));
        uint64_t resident_kib = 0;
        if (value >> resident_kib) {
            out << "# HELP nanika_process_resident_memory_bytes Resident memory of the backend process in bytes.\n"
                << "# TYPE nanika_process_resident_memory_bytes gauge\n"
                << "nanika_process_resident_memory_bytes " << resident_kib * 1024 << '\n';
        }
        break;
    }
    if (auto* descriptors = opendir("/proc/self/fd")) {
        uint64_t count = 0;
        while (auto* entry = readdir(descriptors)) {
            if (entry->d_name[0] != '.') ++count;
        }
        closedir(descriptors);
        out << "# HELP nanika_process_open_fds Open file descriptors of the backend process.\n"
        << "# TYPE nanika_process_open_fds gauge\n"
            << "nanika_process_open_fds " << (count == 0 ? 0 : count - 1) << '\n';
    }
#else
    (void)out;
#endif
}

void write_histogram(std::ostream& out, std::string_view name, const std::string& labels,
                     const Duration& duration) {
    uint64_t cumulative = 0;
    for (size_t index = 0; index < bounds.size(); ++index) {
        cumulative += duration.buckets[index];
        out << name << "_bucket{" << labels << ",le=\"" << bounds[index] << "\"} " << cumulative << '\n';
    }
    out << name << "_bucket{" << labels << ",le=\"+Inf\"} " << duration.count << '\n';
    out << name << "_count{" << labels << "} " << duration.count << '\n';
    out << name << "_sum{" << labels << "} " << duration.sum << '\n';
}

}  // namespace

void configure(bool enabled, bool request_logs, bool browser) {
    browser_collection.store(enabled && browser, std::memory_order_relaxed);
    logging.store(request_logs, std::memory_order_relaxed);
    collecting.store(enabled || request_logs, std::memory_order_relaxed);
}

bool browser_enabled() noexcept {
    return browser_collection.load(std::memory_order_relaxed);
}

bool enabled() noexcept {
    return collecting.load(std::memory_order_relaxed);
}

void set_request_id(std::string_view request_id) noexcept {
    current_request_id = request_id;
    current_file_provider = "unknown";
}

void set_file_provider(std::string_view provider) noexcept {
    if (provider == "local") current_file_provider = "local";
    if (provider == "google_drive") current_file_provider = "google_drive";
}

void begin_request() noexcept {
    in_flight.fetch_add(1, std::memory_order_relaxed);
}

void end_request(std::string_view route, std::string_view method, int status,
                 Clock::time_point start, std::string_view request_id, std::string_view file_access_view) noexcept {
    in_flight.fetch_sub(1, std::memory_order_relaxed);
    const auto provider = current_file_provider;
    const bool file_access = !file_access_view.empty();
    set_request_id({});
    try {
        const auto seconds = elapsed(start);
        const std::string normalized_route(route);
        const std::string normalized_method(method);
        const bool reauth_required = file_access_view == "private" && provider == "google_drive" && status == 409;
        const auto access_result = status < 400 ? "success" : reauth_required ? "reauth_required" :
            status >= 500 ? "server_error" : "rejected";
        {
            std::lock_guard lock(metrics_mutex);
            ++metrics.requests[{normalized_route, normalized_method, status}];
            metrics.request_duration[{normalized_route, normalized_method}].record(seconds);
            if (file_access) {
                metrics.file_access[{std::string(file_access_view), std::string(provider), access_result}].record(seconds);
            }
        }

        if (logging.load(std::memory_order_relaxed) &&
            (status >= 500 || reauth_required)) {
            write_log({{"event", "http.request"}, {"route", route}, {"method", method},
                       {"status", status}, {"duration_ms", seconds * 1000}, {"request_id", request_id}});
        }
    } catch (...) {
        // Telemetry is best effort and cannot alter the HTTP response.
    }
    NanikaTracing::end_request(status, file_access ? provider : std::string_view{});
}

void observe(std::string_view operation, std::string_view result,
             Clock::time_point start, int upstream_status, bool log_event) noexcept {
    if (!enabled()) return;
    NanikaTracing::record(operation, result, start, upstream_status);
    try {
        const auto seconds = elapsed(start);
        {
            std::lock_guard lock(metrics_mutex);
            metrics.operations[{std::string(operation), std::string(result)}].record(seconds);
        }
        if (log_event && logging.load(std::memory_order_relaxed)) {
            auto fields = nlohmann::json{{"event", operation}, {"result", result}, {"duration_ms", seconds * 1000}};
            if (upstream_status != 0) fields["upstream_status"] = upstream_status;
            write_log(std::move(fields));
        }
    } catch (...) {
        // Provider operations continue when telemetry fails.
    }
}

bool observe_browser(std::string_view signal, std::string_view view,
                     std::string_view outcome, double milliseconds) noexcept {
    if ((signal != "thumbnail" && signal != "first_frame" &&
         signal != "google_credentials" && signal != "google_headers" && signal != "google_body" &&
         signal != "header_decrypt" && signal != "drive_open" && signal != "drive_catalog" &&
         signal != "drive_quota" && signal != "drive_targets" && signal != "drive_folder" &&
         signal != "drive_upload" && signal != "drive_download") ||
        (view != "private" && view != "shared" && view != "pubshare") ||
        (outcome != "success" && outcome != "error") ||
        !std::isfinite(milliseconds) || milliseconds < 0 || milliseconds > 120000) {
        return false;
    }
    try {
        std::lock_guard lock(metrics_mutex);
        metrics.browser[{std::string(signal), std::string(view), std::string(outcome)}]
            .record(milliseconds / 1000);
        return true;
    } catch (...) {
        return false;
    }
}

std::string prometheus_metrics() {
    Metrics snapshot;
    {
        std::lock_guard lock(metrics_mutex);
        snapshot = metrics;
    }
    std::ostringstream out;
    out.imbue(std::locale::classic());
    write_process_metrics(out);
    out << "# HELP nanika_http_requests_in_flight HTTP requests currently being handled by the backend.\n"
        << "# TYPE nanika_http_requests_in_flight gauge\n"
        << "nanika_http_requests_in_flight " << in_flight.load(std::memory_order_relaxed) << '\n'
        << "# HELP nanika_http_requests_total Completed HTTP requests by normalized route, method and status.\n"
        << "# TYPE nanika_http_requests_total counter\n";
    for (const auto& [key, count] : snapshot.requests) {
        const auto& [route, method, status] = key;
        out << "nanika_http_requests_total{route=\"" << route << "\",method=\"" << method
            << "\",status=\"" << status << "\"} " << count << '\n';
    }
    out << "# HELP nanika_http_request_duration_seconds Backend HTTP request handling duration in seconds.\n"
        << "# TYPE nanika_http_request_duration_seconds histogram\n";
    for (const auto& [key, duration] : snapshot.request_duration) {
        const auto& [route, method] = key;
        write_histogram(out, "nanika_http_request_duration_seconds",
                        "route=\"" + route + "\",method=\"" + method + "\"", duration);
    }
    out << "# HELP nanika_file_access_duration_seconds File access control request duration in seconds.\n"
        << "# TYPE nanika_file_access_duration_seconds histogram\n";
    for (const auto& [key, duration] : snapshot.file_access) {
        const auto& [view, provider, result] = key;
        write_histogram(out, "nanika_file_access_duration_seconds",
                        "view=\"" + view + "\",provider=\"" + provider + "\",result=\"" + result + "\"", duration);
    }
    out << "# HELP nanika_operation_duration_seconds Instrumented backend operation duration in seconds.\n"
        << "# TYPE nanika_operation_duration_seconds histogram\n";
    for (const auto& [key, duration] : snapshot.operations) {
        const auto& [operation, result] = key;
        write_histogram(out, "nanika_operation_duration_seconds",
                        "operation=\"" + operation + "\",result=\"" + result + "\"", duration);
    }
    out << "# HELP nanika_browser_duration_seconds Browser-reported media timing in seconds.\n"
        << "# TYPE nanika_browser_duration_seconds histogram\n";
    for (const auto& [key, duration] : snapshot.browser) {
        const auto& [signal, view, outcome] = key;
        write_histogram(out, "nanika_browser_duration_seconds",
                        "signal=\"" + signal + "\",view=\"" + view + "\",outcome=\"" + outcome + "\"", duration);
    }
    return out.str();
}

}  // namespace NanikaTelemetry
