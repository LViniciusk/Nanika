#include "observability/Tracing.hpp"

#include <array>
#include <iostream>
#include <memory>
#include <utility>

#include <opentelemetry/exporters/otlp/otlp_http_exporter_factory.h>
#include <opentelemetry/exporters/otlp/otlp_http_exporter_options.h>
#include <opentelemetry/sdk/resource/resource.h>
#include <opentelemetry/sdk/trace/batch_span_processor_factory.h>
#include <opentelemetry/sdk/trace/tracer_provider_factory.h>
#include <opentelemetry/sdk/trace/samplers/trace_id_ratio.h>
#include <opentelemetry/trace/tracer.h>

namespace NanikaTracing {
namespace {

namespace otel = opentelemetry;
namespace sdk = otel::sdk::trace;
namespace otlp = otel::exporter::otlp;
namespace trace = otel::trace;
using SteadyClock = std::chrono::steady_clock;

std::unique_ptr<sdk::TracerProvider> provider;
otel::nostd::shared_ptr<trace::Tracer> tracer;
thread_local otel::nostd::shared_ptr<trace::Span> request_span;

otel::nostd::string_view as_otel(std::string_view value) noexcept {
    return {value.data(), value.size()};
}

bool failure(std::string_view result) noexcept {
    return result != "success" && result != "acquired";
}

}  // namespace

void configure(const std::string& endpoint, double sample_ratio) noexcept {
    if (endpoint.empty() || sample_ratio <= 0) return;
    try {
        otlp::OtlpHttpExporterOptions options;
        options.url = endpoint;
        options.timeout = std::chrono::seconds(2);
        auto exporter = otlp::OtlpHttpExporterFactory::Create(options);
        sdk::BatchSpanProcessorOptions batch;
        batch.max_queue_size = 2048;
        batch.max_export_batch_size = 128;
        batch.schedule_delay_millis = std::chrono::milliseconds(500);
        auto processor = sdk::BatchSpanProcessorFactory::Create(std::move(exporter), batch);
        auto resource = otel::sdk::resource::Resource::Create({{"service.name", "nanika-api"}});
        provider = sdk::TracerProviderFactory::Create(std::move(processor), resource,
            std::make_unique<sdk::TraceIdRatioBasedSampler>(sample_ratio));
        tracer = provider->GetTracer("nanika");
    } catch (...) {
        std::cerr << "[Telemetry] OpenTelemetry initialization failed.\n";
    }
}

void shutdown() noexcept {
    if (provider) provider->Shutdown(std::chrono::seconds(3));
    tracer = nullptr;
    provider.reset();
}

void begin_request(std::string_view route, std::string_view method, std::string_view request_id) noexcept {
    if (!tracer) return;
    try {
        trace::StartSpanOptions options;
        options.kind = trace::SpanKind::kServer;
        const std::string name = std::string(method) + " " + std::string(route);
        request_span = tracer->StartSpan(as_otel(name), options);
        request_span->SetAttribute("http.request.method", as_otel(method));
        request_span->SetAttribute("http.route", as_otel(route));
        request_span->SetAttribute("nanika.request_id", as_otel(request_id));
    } catch (...) {
        request_span = nullptr;
    }
}

void end_request(int status, std::string_view storage_provider) noexcept {
    if (!request_span) return;
    request_span->SetAttribute("http.response.status_code", status);
    if (!storage_provider.empty()) request_span->SetAttribute("nanika.storage.provider", as_otel(storage_provider));
    if (status >= 500 || (status == 409 && storage_provider == "google_drive")) {
        request_span->SetStatus(trace::StatusCode::kError);
    }
    request_span->End();
    request_span = nullptr;
}

void record(std::string_view operation, std::string_view result,
            SteadyClock::time_point start, int upstream_status) noexcept {
    if (!tracer || !request_span || !request_span->IsRecording()) return;
    try {
        trace::StartSpanOptions options;
        options.parent = request_span->GetContext();
        options.start_steady_time = otel::common::SteadyTimestamp(start);
        options.start_system_time = otel::common::SystemTimestamp(
            std::chrono::system_clock::now() - (SteadyClock::now() - start));
        const bool oauth = operation == "google_oauth_refresh" || operation == "google_oauth_exchange";
        const bool google_quota = operation == "google_storage_quota";
        if (oauth || google_quota) {
            options.kind = trace::SpanKind::kClient;
        }
        auto span = tracer->StartSpan(as_otel(operation), options);
        span->SetAttribute("nanika.result", as_otel(result));
        if (oauth || google_quota) {
            span->SetAttribute("server.address", oauth ? "oauth2.googleapis.com" : "www.googleapis.com");
            span->SetAttribute("http.request.method", oauth ? "POST" : "GET");
            if (upstream_status) span->SetAttribute("http.response.status_code", upstream_status);
        }
        if (operation == "postgres_pool_wait" || operation == "postgres_file_lookup") {
            span->SetAttribute("db.system.name", "postgresql");
        }
        if (failure(result)) span->SetStatus(trace::StatusCode::kError);
        span->End();
    } catch (...) {
        // Export is best effort.
    }
}

std::string trace_id() {
    if (!request_span || !request_span->GetContext().IsSampled()) return {};
    std::array<char, 32> buffer{};
    request_span->GetContext().trace_id().ToLowerBase16(buffer);
    return {buffer.data(), buffer.size()};
}

std::string span_id() {
    if (!request_span || !request_span->GetContext().IsSampled()) return {};
    std::array<char, 16> buffer{};
    request_span->GetContext().span_id().ToLowerBase16(buffer);
    return {buffer.data(), buffer.size()};
}

}  // namespace NanikaTracing
