#include <catch2/catch_test_macros.hpp>

#include "app/ApiRouter.hpp"
#include "modules/drive/FolderManager.hpp"
#include "test_helpers.hpp"
#include "utils/RandomIds.hpp"

#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <sstream>
#include <string>
#include <utility>

namespace {

constexpr const char* old_avatar = "https://old.example.invalid/avatar";

std::string make_png_payload() {
    return std::string("\x89PNG\r\n\x1a\n", 8) + "B96-SYNTHETIC-PNG-BODY";
}

std::string make_jpeg_payload() {
    return std::string("\xFF\xD8\xFF\xE0", 4) + "B96-SYNTHETIC-JPEG-BODY";
}

std::string make_webp_payload() {
    return std::string("RIFF\x24\x00\x00\x00WEBP", 12) + "B96-SYNTHETIC-WEBP-BODY";
}

std::string make_gif_payload() {
    return std::string("GIF89a", 6) + "B96-SYNTHETIC-GIF-BODY";
}

struct StorageScope {
    std::filesystem::path root;
    std::string previous;
    bool had_previous = false;

    StorageScope() {
        root = std::filesystem::temp_directory_path() / ("nanika_b96_avatars_" + UuidUtils::generate_uuid_v4());
        std::filesystem::create_directories(root);
        if (const char* current = std::getenv("NANIKA_STORAGE_PATH")) {
            previous = current;
            had_previous = true;
        }
        set_test_environment("NANIKA_STORAGE_PATH", root.string().c_str());
    }

    ~StorageScope() {
        if (had_previous) {
            set_test_environment("NANIKA_STORAGE_PATH", previous.c_str());
        } else {
#ifdef _WIN32
            _putenv_s("NANIKA_STORAGE_PATH", "");
#else
            unsetenv("NANIKA_STORAGE_PATH");
#endif
        }
        std::error_code ec;
        std::filesystem::remove_all(root, ec);
    }
};

struct B96ProfileScenario {
    StorageScope storage;
    DatabasePool pool{1, get_secure_conn_string()};
    MockEmailService email;
    AuthService auth{"b96-synthetic-secret", "b96-synthetic-pepper", &email};
    FolderManager folders{pool};
    ApiRouter router{pool, auth, folders};
    const std::string username = "b96_" + UuidUtils::generate_uuid_v4();
    uint64_t user_id = 0;
    std::string token;

    B96ProfileScenario() {
        {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            const auto result = txn.exec(
                "INSERT INTO users (username, email, password_hash, is_email_verified, avatar_url) "
                "VALUES ($1, $2, 'b96-synthetic-hash', TRUE, $3) RETURNING id",
                pqxx::params{username, username + "@test.invalid", old_avatar});
            user_id = result[0][0].as<uint64_t>();
            txn.commit();
        }
        token = auth.generate_token(user_id);
    }

    ~B96ProfileScenario() {
        try {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM users WHERE id = $1", pqxx::params{user_id});
            txn.commit();
        } catch (...) {
        }
    }

    std::pair<std::string, std::string> avatar_state() {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        const auto result = txn.exec("SELECT avatar_url, xmin::text FROM users WHERE id = $1",
                                     pqxx::params{user_id});
        const auto state = std::make_pair(result[0][0].as<std::string>(), result[0][1].as<std::string>());
        txn.commit();
        return state;
    }

    crow::request request(const std::string& part_name = "image",
                          const std::string& image = make_png_payload()) const {
        crow::request req;
        req.url = "/users/me/profile-pic";
        req.method = crow::HTTPMethod::Post;
        req.add_header("Authorization", "Bearer " + token);
        req.add_header("Content-Type", "multipart/form-data; boundary=B96Boundary");
        req.body =
            "--B96Boundary\r\n"
            "Content-Disposition: form-data; name=\"" + part_name + "\"; "
            "filename=\"B96-FILENAME-SENTINEL.png\"\r\n"
            "X-B96-Metadata: B96-HEADER-SENTINEL\r\n"
            "Content-Type: image/png\r\n\r\n" + image + "\r\n"
            "--B96Boundary--\r\n";
        return req;
    }
};

struct LogCapture {
    std::ostringstream output;
    std::ostringstream errors;
    std::streambuf* previous_output = std::cout.rdbuf(output.rdbuf());
    std::streambuf* previous_errors = std::cerr.rdbuf(errors.rdbuf());

    ~LogCapture() {
        std::cout.rdbuf(previous_output);
        std::cerr.rdbuf(previous_errors);
    }
};

}  // namespace

TEST_CASE("B.96 local avatar stores validated image, serves safely, and cleans previous file on replace",
          "[b96][api][profile][security][local-storage]") {
    struct FormatCase {
        const char* label;
        std::string payload;
        const char* ext;
        const char* mime;
    };
    const FormatCase formats[] = {
        {"PNG", make_png_payload(), ".png", "image/png"},
        {"JPEG", make_jpeg_payload(), ".jpg", "image/jpeg"},
        {"WebP", make_webp_payload(), ".webp", "image/webp"},
        {"GIF", make_gif_payload(), ".gif", "image/gif"},
    };

    for (const auto& fmt : formats) {
        DYNAMIC_SECTION(fmt.label) {
            B96ProfileScenario scenario;
            const auto upload = scenario.router.users_routes_for_testing().handle_update_profile_pic(
                scenario.request("image", fmt.payload));
            REQUIRE(upload.code == 200);
            const auto body = crow::json::load(upload.body);
            REQUIRE(body);
            const std::string avatar_url = body["avatar_url"].s();
            REQUIRE(avatar_url.rfind("/backend/users/avatars/u" + std::to_string(scenario.user_id) + "_", 0) == 0);
            REQUIRE(avatar_url.ends_with(fmt.ext));
            CHECK(scenario.avatar_state().first == avatar_url);
            CHECK(scenario.pool.get_available_count() == 1);

            const std::string filename = avatar_url.substr(std::string("/backend/users/avatars/").size());
            auto served = scenario.router.users_routes_for_testing().handle_get_avatar(filename);
            REQUIRE(served.code == 200);
            CHECK(served.body == fmt.payload);
            CHECK(served.get_header_value("Content-Type") == fmt.mime);
            CHECK(served.get_header_value("X-Content-Type-Options") == "nosniff");
            CHECK(served.get_header_value("Content-Security-Policy") == "default-src 'none'; sandbox");
        }
    }

    B96ProfileScenario scenario;
    const auto first_res = scenario.router.users_routes_for_testing().handle_update_profile_pic(
        scenario.request("image", make_png_payload()));
    REQUIRE(first_res.code == 200);
    const std::string first_url = crow::json::load(first_res.body)["avatar_url"].s();
    const std::string first_file = first_url.substr(std::string("/backend/users/avatars/").size());
    REQUIRE(std::filesystem::exists(scenario.storage.root / "avatars" / first_file));

    const auto second_res = scenario.router.users_routes_for_testing().handle_update_profile_pic(
        scenario.request("image", make_jpeg_payload()));
    REQUIRE(second_res.code == 200);
    const std::string second_url = crow::json::load(second_res.body)["avatar_url"].s();
    const std::string second_file = second_url.substr(std::string("/backend/users/avatars/").size());

    CHECK(second_url != first_url);
    CHECK_FALSE(std::filesystem::exists(scenario.storage.root / "avatars" / first_file));
    CHECK(std::filesystem::exists(scenario.storage.root / "avatars" / second_file));
}

TEST_CASE("B.96 invalid auth, unsupported formats, oversized images, and traversal attempts are rejected",
          "[b96][api][profile][security][validation]") {
    B96ProfileScenario scenario;
    const auto initial = scenario.avatar_state();
    auto request = scenario.request();
    int expected = 400;

    SECTION("missing auth") {
        request.headers.erase("Authorization");
        expected = 401;
    }
    SECTION("invalid auth") {
        request.headers.erase("Authorization");
        request.add_header("Authorization", "Bearer b96-invalid-token");
        expected = 401;
    }
    SECTION("invalid content type") {
        request.headers.erase("Content-Type");
        request.add_header("Content-Type", "application/json");
        request.body = "{}";
    }
    SECTION("missing image part") { request = scenario.request("not-image"); }
    SECTION("empty image part") { request = scenario.request("image", ""); }
    SECTION("malformed multipart without image") { request.body = "B96-MALFORMED-MULTIPART"; }
    SECTION("SVG script payload rejected") {
        request = scenario.request("image", "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>");
    }
    SECTION("HTML payload rejected") { request = scenario.request("image", "<html><body>xss</body></html>"); }
    SECTION("plain text payload rejected") { request = scenario.request("image", "not-an-image"); }
    SECTION("oversized image rejected with 413") {
        std::string oversized = make_png_payload();
        oversized.resize(5 * 1024 * 1024 + 1, 'x');
        request = scenario.request("image", oversized);
        expected = 413;
    }

    const auto response = scenario.router.users_routes_for_testing().handle_update_profile_pic(request);
    CHECK(response.code == expected);
    CHECK(scenario.avatar_state() == initial);
    CHECK_FALSE(std::filesystem::exists(scenario.storage.root / "avatars"));

    CHECK(scenario.router.users_routes_for_testing().handle_get_avatar("../secret.png").code == 400);
    CHECK(scenario.router.users_routes_for_testing().handle_get_avatar("u1_12345678.svg").code == 400);
    CHECK(scenario.router.users_routes_for_testing().handle_get_avatar("u1_00000000-0000-4000-8000-000000000000.png").code == 404);
}

TEST_CASE("B.96 profile logs contain no multipart image or auth secrets",
          "[b96][api][profile][security][privacy]") {
    B96ProfileScenario scenario;
    crow::response response;
    std::string logs;
    {
        LogCapture capture;
        response = scenario.router.users_routes_for_testing().handle_update_profile_pic(
            scenario.request("image", "<svg>B96-SVG-SENTINEL</svg>"));
        logs = capture.output.str() + capture.errors.str();
    }
    CHECK(response.code == 400);
    for (const char* sentinel : {"B96-FILENAME-SENTINEL", "B96-HEADER-SENTINEL",
                               "B96-SVG-SENTINEL", "Authorization"}) {
        CHECK(logs.find(sentinel) == std::string::npos);
    }
    CHECK(logs.find(scenario.token) == std::string::npos);
}
