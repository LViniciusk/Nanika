#pragma once

#include "crow_all.h"
#include "observability/Telemetry.hpp"
#include "observability/Tracing.hpp"
#include "utils/RandomIds.hpp"

struct TelemetryMiddleware {
    struct context {
        NanikaTelemetry::Clock::time_point start{};
        std::string request_id;
    };

    static std::string_view route_for(const crow::request& req) noexcept {
        return req.nanika_route_pattern ? std::string_view(*req.nanika_route_pattern) : "unmatched";
    }

    void before_handle(crow::request& req, crow::response&, context& ctx) {
        if (!NanikaTelemetry::enabled() || (req.url == "/metrics" || req.url == "/telemetry/browser")) return;
        ctx.start = NanikaTelemetry::Clock::now();
        try {
            ctx.request_id = UuidUtils::generate_uuid_v4();
        } catch (...) {
            return;
        }
        NanikaTelemetry::set_request_id(ctx.request_id);
        NanikaTelemetry::begin_request();
        NanikaTracing::begin_request(route_for(req), crow::method_name(req.method), ctx.request_id);
    }

    void after_handle(crow::request& req, crow::response& res, context& ctx) {
        if (ctx.request_id.empty()) return;
        const auto route = route_for(req);
        std::string_view file_access_view;
        if (req.method == crow::HTTPMethod::Get) {
            if (route == "/files/<int>/download") file_access_view = "private";
            if (route == "/share/<string>" || route == "/share/<string>/download") {
                file_access_view = "shared";
            }
            if (route == "/pubshare/public/<string>" ||
                route == "/pubshare/items/<int>/download" ||
                route == "/pubshare/items/<int>/content") {
                file_access_view = "pubshare";
            }
        }
        NanikaTelemetry::end_request(route, crow::method_name(req.method), res.code, ctx.start,
                                     ctx.request_id, file_access_view);
        res.set_header("X-Request-ID", ctx.request_id);
        if (NanikaTelemetry::browser_enabled()) res.set_header("X-Nanika-Telemetry", "1");
        ctx.request_id.clear();
    }
};
