#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FileManager.hpp"
#include "modules/drive/FolderManager.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "test_helpers.hpp"
#include <crow_all.h>
#include <filesystem>
#include <string>

namespace {

struct TrashRetentionFixture {
    DatabasePool pool{2, get_secure_conn_string()};
    MockEmailService mock_email;
    AuthService auth{"trash_retention_pepper", "trash_retention_secret", &mock_email};
    FileManager file_mgr{pool};
    FolderManager folder_mgr{pool};
    FileChunker chunker{"./test_trash_retention/"};
    ApiRouter router{pool, auth, folder_mgr, &file_mgr, &chunker};

    int user_a_id = 0;
    int user_b_id = 0;
    std::string token_a;
    std::string token_b;

    TrashRetentionFixture() {
        std::filesystem::create_directories("./test_trash_retention/");
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE username IN ('trash_retention_a', 'trash_retention_b')");
        user_a_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('trash_retention_a', 'trash_retention_a@test.com', 'hash_a', true) RETURNING id"
        )[0][0].as<int>();
        user_b_id = txn.exec(
            "INSERT INTO users (username, email, password_hash, is_email_verified) "
            "VALUES ('trash_retention_b', 'trash_retention_b@test.com', 'hash_b', true) RETURNING id"
        )[0][0].as<int>();
        txn.commit();
        token_a = auth.generate_token(static_cast<uint64_t>(user_a_id));
        token_b = auth.generate_token(static_cast<uint64_t>(user_b_id));
    }

    ~TrashRetentionFixture() {
        try {
            auto conn = pool.acquire_connection();
            pqxx::work txn(*conn);
            txn.exec("DELETE FROM users WHERE username IN ('trash_retention_a', 'trash_retention_b')");
            txn.commit();
        } catch (...) {
        }
        std::filesystem::remove_all("./test_trash_retention/");
    }

    crow::response get(const std::string& token) {
        crow::request req;
        req.url = "/users/me/trash-retention";
        req.method = crow::HTTPMethod::Get;
        if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
        return router.users_routes_for_testing().handle_get_trash_retention(req);
    }

    crow::response put(const std::string& body, const std::string& token) {
        crow::request req;
        req.url = "/users/me/trash-retention";
        req.method = crow::HTTPMethod::Put;
        req.body = body;
        if (!token.empty()) req.add_header("Authorization", "Bearer " + token);
        return router.users_routes_for_testing().handle_set_trash_retention(req);
    }

    int stored_days(int user_id) {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        const auto rows = txn.exec(
            "SELECT trash_retention_days FROM users WHERE id = $1",
            pqxx::params{user_id});
        txn.commit();
        return rows[0][0].as<int>();
    }
};

}  // namespace

TEST_CASE("API Trash - Retencao configuravel por usuario", "[api][trash][retention]") {
    TrashRetentionFixture fx;

    SECTION("novos usuarios comecam com 30 dias") {
        const auto res = fx.get(fx.token_a);
        REQUIRE(res.code == 200);
        const auto body = crow::json::load(res.body);
        REQUIRE(body);
        REQUIRE(body["days"].i() == 30);
        REQUIRE(fx.stored_days(fx.user_a_id) == 30);
    }

    SECTION("aceita exatamente 7, 30 e 90 dias e persiste cada valor") {
        for (const int days : {7, 30, 90}) {
            const auto update = fx.put(R"({"days":)" + std::to_string(days) + "}", fx.token_a);
            REQUIRE(update.code == 200);
            REQUIRE(crow::json::load(update.body)["days"].i() == days);
            REQUIRE(fx.stored_days(fx.user_a_id) == days);

            const auto read = fx.get(fx.token_a);
            REQUIRE(read.code == 200);
            REQUIRE(crow::json::load(read.body)["days"].i() == days);
        }
    }

    SECTION("rejeita valores fora da politica sem alterar o valor atual") {
        REQUIRE(fx.put(R"({"days":7})", fx.token_a).code == 200);

        for (const int invalid : {0, 1, 6, 8, 15, 29, 31, 89, 91, 365, -1, -30}) {
            const auto res = fx.put(R"({"days":)" + std::to_string(invalid) + "}", fx.token_a);
            REQUIRE(res.code == 400);
            REQUIRE(fx.stored_days(fx.user_a_id) == 7);
        }
    }

    SECTION("rejeita corpo ausente, tipo errado e campo desconhecido") {
        REQUIRE(fx.put("", fx.token_a).code == 400);
        REQUIRE(fx.put("{}", fx.token_a).code == 400);
        REQUIRE(fx.put(R"({"days":"7"})", fx.token_a).code == 400);
        REQUIRE(fx.put(R"({"days":null})", fx.token_a).code == 400);
        REQUIRE(fx.put(R"({"days":7.5})", fx.token_a).code == 400);
        REQUIRE(fx.stored_days(fx.user_a_id) == 30);
    }

    SECTION("exige autenticacao para ler e escrever") {
        REQUIRE(fx.get("").code == 401);
        REQUIRE(fx.put(R"({"days":7})", "").code == 401);
        REQUIRE(fx.stored_days(fx.user_a_id) == 30);
    }

    SECTION("a politica e isolada por usuario") {
        REQUIRE(fx.put(R"({"days":7})", fx.token_a).code == 200);
        REQUIRE(fx.put(R"({"days":90})", fx.token_b).code == 200);

        REQUIRE(fx.stored_days(fx.user_a_id) == 7);
        REQUIRE(fx.stored_days(fx.user_b_id) == 90);
        REQUIRE(crow::json::load(fx.get(fx.token_a).body)["days"].i() == 7);
        REQUIRE(crow::json::load(fx.get(fx.token_b).body)["days"].i() == 90);
    }

    SECTION("token invalido nao altera a politica") {
        const auto res = fx.put(R"({"days":90})", "token-invalido");
        REQUIRE(res.code == 401);
        REQUIRE(fx.stored_days(fx.user_a_id) == 30);
    }
}
