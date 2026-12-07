#include <catch2/catch_test_macros.hpp>

#include "app/ApiRouter.hpp"
#include "utils.hpp"

TEST_CASE("A configuração pública expõe o Client ID e a origem de upload", "[api][routes][oauth]") {
    ApiRouter router;
    NanikaCrowApp app;
    router.setup_routes(app);
    app.validate();

    crow::request request;
    request.url = "/api/config";
    request.method = crow::HTTPMethod::Get;
    crow::response response;
    app.handle_full(request, response);

    REQUIRE(response.code == 200);
    CHECK(response.get_header_value("Content-Type") == "application/json");
    CHECK(response.get_header_value("Cache-Control") == "no-store");
    const auto body = crow::json::load(response.body);
    REQUIRE(body);
    REQUIRE(body.size() == 3);
    REQUIRE(body.has("client_id"));
    REQUIRE(body.has("upload_origin"));
    REQUIRE(body.has("pubshare_enabled"));
    const auto client_id = Utils::get().get_var("GOOGLE_CLIENT_ID");
    if (client_id.empty()) {
        CHECK(body["client_id"].t() == crow::json::type::Null);
    } else {
        CHECK(std::string(body["client_id"].s()) == client_id);
    }
    REQUIRE(body["upload_origin"].t() == crow::json::type::String);
    CHECK(std::string(body["upload_origin"].s()) == DeploymentConfig::upload_origin_from_environment());
    const bool expected_pubshare = DeploymentConfig::pubshare_enabled_from_environment();
    CHECK(body["pubshare_enabled"].t() ==
          (expected_pubshare ? crow::json::type::True : crow::json::type::False));
}

TEST_CASE("Sondas de sistema mantêm contratos distintos", "[api][routes][healthcheck]") {
    ApiRouter router;
    NanikaCrowApp app;
    router.setup_routes(app);
    app.validate();

    const auto get = [&](const char* path) {
        crow::request request;
        request.url = path;
        request.method = crow::HTTPMethod::Get;
        crow::response response;
        app.handle_full(request, response);
        return response;
    };

    auto health = get("/health");
    REQUIRE(health.code == 200);
    REQUIRE(health.body == R"({"status":"online"})");
    REQUIRE(health.get_header_value("Content-Type") == "application/json");

    auto ready = get("/ready");
    REQUIRE(ready.code == 503);
    REQUIRE(ready.body == R"({"status":"unavailable"})");
    REQUIRE(ready.get_header_value("Content-Type") == "application/json");
    REQUIRE(ready.get_header_value("Cache-Control") == "no-store");

    auto quota = get("/users/me/quota");
    REQUIRE(quota.code == 401);
}
