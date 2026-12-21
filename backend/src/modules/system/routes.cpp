#include "routes.hpp"
#include "app/DeploymentConfig.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "shared/http/request_utils.hpp"
#include "utils.hpp"

#include <fstream>
#include <mutex>
#include <sstream>
#include <unordered_map>

namespace nanika::system {
namespace {
void apply_docs_response_headers(crow::response& response) {
    response.set_header("X-Content-Type-Options", "nosniff");
    response.set_header("Referrer-Policy", "no-referrer");
    response.set_header("X-Frame-Options", "DENY");
    response.set_header("Cache-Control", "no-store");
}

// Callers supply only literal whitelisted paths, never request data.
crow::response read_docs_file(const char* file, const char* mime) {
    static std::mutex cache_mutex;
    static std::unordered_map<std::string, std::string> cache;

    {
        std::lock_guard<std::mutex> lock(cache_mutex);
        const auto it = cache.find(file);
        if (it != cache.end()) {
            crow::response response(it->second);
            response.set_header("Content-Type", mime);
            apply_docs_response_headers(response);
            return response;
        }
    }

    std::ifstream input(std::string("./docs/") + file, std::ios::binary);
    if (!input.is_open()) {
        input.clear();
        input.open(std::string("../../docs/") + file, std::ios::binary);
    }
    crow::response response(503, "Service Unavailable");
    response.set_header("Content-Type", "text/plain; charset=utf-8");
    if (input.is_open() && input.good()) {
        std::stringstream buffer;
        buffer << input.rdbuf();
        if (!input.bad() && !buffer.fail()) {
            std::string body = buffer.str();
            {
                std::lock_guard<std::mutex> lock(cache_mutex);
                cache.emplace(file, body);
            }
            response = crow::response(std::move(body));
            response.set_header("Content-Type", mime);
        }
    }
    apply_docs_response_headers(response);
    return response;
}

}  // namespace

void register_routes(NanikaCrowApp& app, DatabasePool* pool, bool pubshare_enabled) {
    CROW_ROUTE(app, "/api/config").methods(crow::HTTPMethod::Get)
    ([upload_origin = DeploymentConfig::upload_origin_from_environment(), pubshare_enabled]() {
        crow::json::wvalue config;
        const auto client_id = Utils::get().get_var("GOOGLE_CLIENT_ID");
        if (client_id.empty()) config["client_id"] = nullptr;
        else config["client_id"] = client_id;
        config["upload_origin"] = upload_origin;
        config["pubshare_enabled"] = pubshare_enabled;
        crow::response response(200, config);
        response.set_header("Content-Type", "application/json");
        http::apply_sensitive_response_headers(response);
        return response;
    });

    const auto docs_html = [](bool trailing_slash) {
        const std::string assets = trailing_slash ? "assets/" : "docs/assets/";
        const std::string html =
            "<!DOCTYPE html><html lang=\"pt-br\"><head>"
            "<meta charset=\"UTF-8\"><title>Nanika API Docs</title>"
            "<link rel=\"stylesheet\" href=\"" + assets + "swagger-ui.css\">"
            "</head><body><div id=\"swagger-ui\"></div>"
            "<script src=\"" + assets + "swagger-ui-bundle.js\" defer></script>"
            "<script src=\"" + assets + "swagger-init.js\" defer></script>"
            "</body></html>";
        auto response = crow::response(html);
        response.set_header("Content-Type", "text/html; charset=utf-8");
        response.set_header("Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
            "font-src 'self'; connect-src 'self'; base-uri 'none'; object-src 'none'; "
            "frame-ancestors 'none'; form-action 'none';");
        apply_docs_response_headers(response);
        return response;
    };
    CROW_ROUTE(app, "/api/docs").methods(crow::HTTPMethod::Get)
    ([docs_html]() { return docs_html(false); });

    CROW_ROUTE(app, "/api/docs/swagger.yaml").methods(crow::HTTPMethod::Get)
    ([]() { return read_docs_file("swagger.yaml", "text/yaml; charset=utf-8"); });
    CROW_ROUTE(app, "/api/docs/assets/swagger-ui.css").methods(crow::HTTPMethod::Get)
    ([]() { return read_docs_file("swagger-ui/swagger-ui.css", "text/css; charset=utf-8"); });
    CROW_ROUTE(app, "/api/docs/assets/swagger-ui-bundle.js").methods(crow::HTTPMethod::Get)
    ([]() { return read_docs_file("swagger-ui/swagger-ui-bundle.js", "application/javascript; charset=utf-8"); });
    CROW_ROUTE(app, "/api/docs/assets/swagger-init.js").methods(crow::HTTPMethod::Get)
    ([]() { return read_docs_file("swagger-ui/swagger-init.js", "application/javascript; charset=utf-8"); });

    // Crow selects the first matching route; keep this slash-only alias after the whitelist.
    CROW_ROUTE(app, "/api/docs<path>").methods(crow::HTTPMethod::Get)
    ([docs_html](const std::string& suffix) {
        if (suffix != "/") return crow::response(404);
        return docs_html(true);
    });

    CROW_ROUTE(app, "/ready").methods(crow::HTTPMethod::Get)
    ([pool]() {
        bool ready = false;
        try {
            if (pool) {
                auto conn = pool->acquire_connection();
                pqxx::work txn(*conn);
                txn.exec("SET LOCAL statement_timeout = '1s'");
                ready = !txn.exec("SELECT 1").empty();
            }
        } catch (const std::exception&) {}
        crow::response response(ready ? 200 : 503, ready ? R"({"status":"ready"})" : R"({"status":"unavailable"})");
        response.set_header("Content-Type", "application/json");
        response.set_header("Cache-Control", "no-store");
        return response;
    });

    CROW_ROUTE(app, "/health").methods(crow::HTTPMethod::Get)
    ([]() {
        auto res = crow::response(R"({"status":"online"})");
        res.set_header("Content-Type", "application/json");
        return res;
    });
}

}  // namespace nanika::system
