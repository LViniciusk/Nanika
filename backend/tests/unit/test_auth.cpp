#include <catch2/catch_test_macros.hpp>
#include "modules/auth/AuthService.hpp"
#include "test_helpers.hpp"
#include <sodium.h>
#include <string>
#include <stdexcept>
#include <algorithm>
#include <array>
#include <cstring>
#include "shared/crypto/ScopedMemoryWipe.hpp"

TEST_CASE("Sensitive guards wipe live buffers during return and unwinding", "[auth][security-track-a][memory-wipe]") {
    for (const bool fail : {false, true}) {
        std::string sensitive(64, 'x');
        char temporary[128];
        std::memset(temporary, 'y', sizeof(temporary));
        try {
            AuthDetail::ScopedMemoryWipe string_wipe(sensitive);
            AuthDetail::ScopedMemoryWipe buffer_wipe(temporary, sizeof(temporary));
            if (fail) throw std::runtime_error("TEST_FAILURE");
        } catch (const std::runtime_error&) {}
        REQUIRE(std::all_of(sensitive.begin(), sensitive.end(), [](char c) { return c == 0; }));
        REQUIRE(std::all_of(std::begin(temporary), std::end(temporary), [](char c) { return c == 0; }));
    }
}

TEST_CASE("AuthService accepts hashes produced before scoped cleanup", "[auth][security-track-a][compatibility]") {
    MockEmailService email;
    const std::string password = "track-a-legacy-password";
    const std::string pepper = "track-a-unit-pepper";
    std::array<unsigned char, crypto_generichash_BYTES> pre_hash{};
    std::array<char, crypto_generichash_BYTES * 2 + 1> hex{};
    char hash[crypto_pwhash_STRBYTES]{};
    AuthService auth(pepper, "track-a-unit-jwt", &email);
    REQUIRE(crypto_generichash(pre_hash.data(), pre_hash.size(),
        reinterpret_cast<const unsigned char*>(password.data()), password.size(),
        reinterpret_cast<const unsigned char*>(pepper.data()), pepper.size()) == 0);
    sodium_bin2hex(hex.data(), hex.size(), pre_hash.data(), pre_hash.size());
    REQUIRE(crypto_pwhash_str(hash, hex.data(), hex.size() - 1,
        crypto_pwhash_OPSLIMIT_INTERACTIVE, crypto_pwhash_MEMLIMIT_INTERACTIVE) == 0);
    REQUIRE(auth.verify_password(password, hash));
    REQUIRE_FALSE(auth.verify_password("wrong-password", hash));
    sodium_memzero(pre_hash.data(), pre_hash.size());
    sodium_memzero(hex.data(), hex.size());
    sodium_memzero(hash, sizeof(hash));
}

TEST_CASE("B.60 AuthService rejeita PASS_PEPPER fora da boundary", "[auth][security][b60]") {
    MockEmailService mock_email;
    const std::string max_pepper(crypto_generichash_KEYBYTES_MAX, 'p');
    const std::string oversized_pepper(crypto_generichash_KEYBYTES_MAX + 1, 'p');

    SECTION("pepper vazio continua rejeitado pelos dois construtores") {
        REQUIRE_THROWS_AS(
            AuthService("", "B60_secret", &mock_email),
            std::invalid_argument);
        REQUIRE_THROWS_AS(
            AuthService("", "B60_secret", "B60_resend", "B60_validation"),
            std::invalid_argument);
    }

    SECTION("pepper acima do limite e rejeitado pelos dois construtores") {
        REQUIRE_THROWS_AS(
            AuthService(oversized_pepper, "B60_secret", &mock_email),
            std::invalid_argument);
        REQUIRE_THROWS_AS(
            AuthService(oversized_pepper, "B60_secret", "B60_resend", "B60_validation"),
            std::invalid_argument);
    }

    SECTION("pepper exatamente no limite preserva o fluxo de senha") {
        AuthService auth(max_pepper, "B60_secret", &mock_email);
        const auto hash = auth.hash_password("B60_correct_password");

        REQUIRE(auth.verify_password("B60_correct_password", hash));
        REQUIRE_FALSE(auth.verify_password("B60_wrong_password", hash));
    }
}

TEST_CASE("B.38 logout local sem pool falha fechado", "[auth][b38]") {
    MockEmailService mock_email;
    AuthService auth("B38_no_pool_pepper", "B38_no_pool_secret", &mock_email);

    try {
        auth.logout_local("B38ERR1");
        FAIL("logout_local deveria falhar sem pool");
    } catch (const std::runtime_error& error) {
        REQUIRE(std::string(error.what()) == "AUTH_DB_NOT_CONFIGURED");
    }
}
