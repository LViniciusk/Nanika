#include <catch2/catch_test_macros.hpp>
#include "app/ApiRouter.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "test_helpers.hpp"
#include <pqxx/pqxx>
#include <thread>
#include <atomic>

TEST_CASE("API Vault - init exige verification criptografada", "[api][vault]") {
    constexpr uint64_t user_id = 9987;
    constexpr uint64_t user_id_2 = 9988;
    DatabasePool pool(6, get_secure_conn_string());
    MockEmailService email;
    AuthService auth("pepper", "secret", &email);
    FolderManager folders(pool);
    ApiRouter router(pool, auth, folders);

    {
        auto conn = pool.acquire_connection();
        pqxx::work txn(*conn);
        txn.exec("DELETE FROM users WHERE id IN (9987, 9988)");
        txn.exec("INSERT INTO users (id, username, email, password_hash, is_email_verified) "
                 "VALUES (9987, 'vault_api_user', 'vault-api@test.com', 'hash', TRUE), "
                 "       (9988, 'vault_api_user_2', 'vault-api-2@test.com', 'hash', TRUE)");
        txn.commit();
    }
    struct Cleanup {
        DatabasePool& pool;
        ~Cleanup() {
            try {
                auto conn = pool.acquire_connection();
                pqxx::work txn(*conn);
                txn.exec("DELETE FROM users WHERE id IN (9987, 9988)");
                txn.commit();
            } catch (...) {}
        }
    } cleanup{pool};

    const auto token = auth.generate_token(user_id);
    const auto token2 = auth.generate_token(user_id_2);

    SECTION("sem auth retorna 401") {
        crow::request req;
        req.body = R"({"vault_verification":"ciphertext"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(req).code == 401);
    }

    SECTION("payload inválido retorna 400 e não inicializa") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token);
        req.body = R"({})";
        const auto response = router.drive_routes_for_testing().handle_init_vault(req);
        REQUIRE(response.code == 400);
        REQUIRE(response.body.find("VAULT_VERIFICATION_INVALID") != std::string::npos);

        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT is_vault_initialized, vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        REQUIRE(row[0].as<bool>() == false);
        REQUIRE(row[1].is_null());
    }

    SECTION("tipos e tamanho inválidos retornam 400") {
        for (const auto& payload : {
            std::string(R"({"vault_verification":null})"),
            std::string(R"({"vault_verification":123})"),
            std::string(R"({"vault_verification":""})"),
            std::string(R"({"vault_verification":" )")
        }) {
            crow::request req;
            req.add_header("Authorization", "Bearer " + token);
            req.body = payload;
            REQUIRE(router.drive_routes_for_testing().handle_init_vault(req).code == 400);
        }

        crow::request oversized;
        oversized.add_header("Authorization", "Bearer " + token);
        oversized.body = R"({"vault_verification":")" + std::string(16 * 1024 + 1, 'x') + R"("})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(oversized).code == 400);
    }

    SECTION("GET sem auth e GET sem verificação retornam estados seguros") {
        crow::request unauthenticated;
        REQUIRE(router.drive_routes_for_testing().handle_get_vault_verification(unauthenticated).code == 401);

        crow::request get;
        get.add_header("Authorization", "Bearer " + token);
        auto response = router.drive_routes_for_testing().handle_get_vault_verification(get);
        REQUIRE(response.code == 404);
        REQUIRE(response.get_header_value("Cache-Control") == "no-store");
        REQUIRE(response.get_header_value("Pragma") == "no-cache");
    }

    SECTION("valor válido persiste somente ciphertext e GET usa no-store") {
        crow::request init;
        init.add_header("Authorization", "Bearer " + token);
        init.body = R"({"operation":"create","vault_verification":"ciphertext-only"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init).code == 204);

        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT is_vault_initialized, vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        REQUIRE(row[0].as<bool>() == true);
        REQUIRE(row[1].as<std::string>() == "ciphertext-only");

        crow::request get;
        get.add_header("Authorization", "Bearer " + token);
        auto response = router.drive_routes_for_testing().handle_get_vault_verification(get);
        REQUIRE(response.code == 200);
        REQUIRE(response.get_header_value("Cache-Control") == "no-store");
        REQUIRE(response.get_header_value("Pragma") == "no-cache");
        REQUIRE(response.body.find("ciphertext-only") != std::string::npos);
        REQUIRE(response.body.find("vaultKey") == std::string::npos);
    }

    SECTION("operacao create rejeita reinicializacao com 409 Conflict") {
        crow::request req1;
        req1.add_header("Authorization", "Bearer " + token);
        req1.body = R"({"operation":"create","vault_verification":"first-create"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(req1).code == 204);

        // Tentativa de recriar cofre já inicializado deve retornar 409
        crow::request req2;
        req2.add_header("Authorization", "Bearer " + token);
        req2.body = R"({"operation":"create","vault_verification":"second-create"})";
        auto res2 = router.drive_routes_for_testing().handle_init_vault(req2);
        REQUIRE(res2.code == 409);
        REQUIRE(res2.body.find("VAULT_ALREADY_INITIALIZED") != std::string::npos);

        // Verifica que o valor persistido continua sendo o original
        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        REQUIRE(row[0].as<std::string>() == "first-create");
    }

    SECTION("Uma gravação sem operação é rejeitada e preserva a verificação anterior") {
        crow::request init;
        init.add_header("Authorization", "Bearer " + token);
        init.body = R"({"operation":"create","vault_verification":"original-ciphertext"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init).code == 204);
        init.body = R"({"vault_verification":"overwrite-without-operation"})";
        const auto rejected = router.drive_routes_for_testing().handle_init_vault(init);
        REQUIRE(rejected.code == 400);
        REQUIRE(rejected.body.find("INVALID_OPERATION") != std::string::npos);

        const auto saved = router.drive_routes_for_testing().handle_get_vault_verification(init);
        REQUIRE(saved.code == 200);
        REQUIRE(crow::json::load(saved.body)["vault_verification"].s() == "original-ciphertext");
    }

    SECTION("operacao rotate valida compare-and-swap e rejeita conflito com 409") {
        // Inicializa primeiro
        crow::request init;
        init.add_header("Authorization", "Bearer " + token);
        init.body = R"({"operation":"create","vault_verification":"current-v1"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init).code == 204);

        // Rotate sem previous_vault_verification retorna 400
        crow::request bad_rotate;
        bad_rotate.add_header("Authorization", "Bearer " + token);
        bad_rotate.body = R"({"operation":"rotate","vault_verification":"new-v2"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(bad_rotate).code == 400);

        // Rotate com previous incorreto retorna 409 Conflict
        crow::request conflict_rotate;
        conflict_rotate.add_header("Authorization", "Bearer " + token);
        conflict_rotate.body = R"({"operation":"rotate","previous_vault_verification":"wrong-old","vault_verification":"new-v2"})";
        auto res_conflict = router.drive_routes_for_testing().handle_init_vault(conflict_rotate);
        REQUIRE(res_conflict.code == 409);
        REQUIRE(res_conflict.body.find("VAULT_ROTATION_CONFLICT") != std::string::npos);

        // Rotate com previous correto atualiza para new-v2
        crow::request valid_rotate;
        valid_rotate.add_header("Authorization", "Bearer " + token);
        valid_rotate.body = R"({"operation":"rotate","previous_vault_verification":"current-v1","vault_verification":"new-v2"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(valid_rotate).code == 204);

        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        REQUIRE(row[0].as<std::string>() == "new-v2");
    }

    SECTION("operacao invalida retorna 400") {
        crow::request req;
        req.add_header("Authorization", "Bearer " + token);
        req.body = R"({"operation":"unknown_op","vault_verification":"xyz"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(req).code == 400);
    }

    SECTION("duas operacoes create concorrentes no mesmo cofre: exatamente uma 204 e outra 409") {
        std::atomic<bool> gate{false};
        crow::response res_a;
        crow::response res_b;

        std::thread t1([&] {
            while (!gate.load(std::memory_order_acquire)) {}
            crow::request req;
            req.add_header("Authorization", "Bearer " + token);
            req.body = R"({"operation":"create","vault_verification":"create-payload-alpha"})";
            res_a = router.drive_routes_for_testing().handle_init_vault(req);
        });

        std::thread t2([&] {
            while (!gate.load(std::memory_order_acquire)) {}
            crow::request req;
            req.add_header("Authorization", "Bearer " + token);
            req.body = R"({"operation":"create","vault_verification":"create-payload-beta"})";
            res_b = router.drive_routes_for_testing().handle_init_vault(req);
        });

        gate.store(true, std::memory_order_release);
        t1.join();
        t2.join();

        const bool exactly_one_success =
            (res_a.code == 204 && res_b.code == 409) ||
            (res_a.code == 409 && res_b.code == 204);
        REQUIRE(exactly_one_success);

        const auto& conflict_res = (res_a.code == 409) ? res_a : res_b;
        REQUIRE(conflict_res.body.find("VAULT_ALREADY_INITIALIZED") != std::string::npos);

        // Confirma que o ciphertext persistido corresponde exclusivamente a operacao vencedora
        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT is_vault_initialized, vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        REQUIRE(row[0].as<bool>() == true);
        const std::string winner_payload = (res_a.code == 204) ? "create-payload-alpha" : "create-payload-beta";
        REQUIRE(row[1].as<std::string>() == winner_payload);
    }

    SECTION("duas operacoes rotate concorrentes com mesmo previous: apenas uma prevalece e estado corresponde a vencedora") {
        crow::request init_req;
        init_req.add_header("Authorization", "Bearer " + token);
        init_req.body = R"({"operation":"create","vault_verification":"v1-base"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init_req).code == 204);

        std::atomic<bool> gate{false};
        crow::response res_a;
        crow::response res_b;

        std::thread t1([&] {
            while (!gate.load(std::memory_order_acquire)) {}
            crow::request req;
            req.add_header("Authorization", "Bearer " + token);
            req.body = R"({"operation":"rotate","previous_vault_verification":"v1-base","vault_verification":"v2-branch-alpha"})";
            res_a = router.drive_routes_for_testing().handle_init_vault(req);
        });

        std::thread t2([&] {
            while (!gate.load(std::memory_order_acquire)) {}
            crow::request req;
            req.add_header("Authorization", "Bearer " + token);
            req.body = R"({"operation":"rotate","previous_vault_verification":"v1-base","vault_verification":"v2-branch-beta"})";
            res_b = router.drive_routes_for_testing().handle_init_vault(req);
        });

        gate.store(true, std::memory_order_release);
        t1.join();
        t2.join();

        const bool exactly_one_rotate_success =
            (res_a.code == 204 && res_b.code == 409) ||
            (res_a.code == 409 && res_b.code == 204);
        REQUIRE(exactly_one_rotate_success);

        const auto& conflict_res = (res_a.code == 409) ? res_a : res_b;
        REQUIRE(conflict_res.body.find("VAULT_ROTATION_CONFLICT") != std::string::npos);

        // Confirma que o ciphertext persistido corresponde exclusivamente a operacao vencedora
        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row = query.exec("SELECT vault_verification FROM users WHERE id = $1",
                                    pqxx::params{user_id})[0];
        const std::string winner_payload = (res_a.code == 204) ? "v2-branch-alpha" : "v2-branch-beta";
        REQUIRE(row[0].as<std::string>() == winner_payload);
    }

    SECTION("dois usuarios distintos: isolamento completo de cofre, conflitos e verificacoes") {
        // Inicializa cofre do usuario 1
        crow::request init_u1;
        init_u1.add_header("Authorization", "Bearer " + token);
        init_u1.body = R"({"operation":"create","vault_verification":"user1-vault-secret"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init_u1).code == 204);

        // Inicializa cofre do usuario 2
        crow::request init_u2;
        init_u2.add_header("Authorization", "Bearer " + token2);
        init_u2.body = R"({"operation":"create","vault_verification":"user2-vault-secret"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(init_u2).code == 204);

        // Usuario 1 roda rotate para nova versao
        crow::request rotate_u1;
        rotate_u1.add_header("Authorization", "Bearer " + token);
        rotate_u1.body = R"({"operation":"rotate","previous_vault_verification":"user1-vault-secret","vault_verification":"user1-vault-v2"})";
        REQUIRE(router.drive_routes_for_testing().handle_init_vault(rotate_u1).code == 204);

        // Verifica que cofre do usuario 2 permanece rigorosamente intacto
        crow::request get_u2;
        get_u2.add_header("Authorization", "Bearer " + token2);
        auto res_get_u2 = router.drive_routes_for_testing().handle_get_vault_verification(get_u2);
        REQUIRE(res_get_u2.code == 200);
        REQUIRE(res_get_u2.body.find("user2-vault-secret") != std::string::npos);
        REQUIRE(res_get_u2.body.find("user1") == std::string::npos);

        // Usuario 1 tentando rotacionar com ciphertext de outro usuario como previous retorna 409
        crow::request hijack_u1;
        hijack_u1.add_header("Authorization", "Bearer " + token);
        hijack_u1.body = R"({"operation":"rotate","previous_vault_verification":"user2-vault-secret","vault_verification":"evil-vault"})";
        auto res_hijack = router.drive_routes_for_testing().handle_init_vault(hijack_u1);
        REQUIRE(res_hijack.code == 409);
        REQUIRE(res_hijack.body.find("VAULT_ROTATION_CONFLICT") != std::string::npos);

        // Conflito nao altera estado de nenhum dos dois usuarios nem expoe dados
        auto conn = pool.acquire_connection();
        pqxx::nontransaction query(*conn);
        const auto row1 = query.exec("SELECT vault_verification FROM users WHERE id = $1", pqxx::params{user_id})[0];
        const auto row2 = query.exec("SELECT vault_verification FROM users WHERE id = $1", pqxx::params{user_id_2})[0];
        REQUIRE(row1[0].as<std::string>() == "user1-vault-v2");
        REQUIRE(row2[0].as<std::string>() == "user2-vault-secret");
    }
}
