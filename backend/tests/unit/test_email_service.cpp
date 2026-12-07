#include <catch2/catch_test_macros.hpp>
#include "infrastructure/email/EmailService.hpp"

#include <cpr/cpr.h>
#include <nlohmann/json.hpp>
#include <stdexcept>
#include <string>
#include <utility>

class MockEmailServiceUnit : public EmailService {
public:
    explicit MockEmailServiceUnit(const std::string& validation_key = "eu_amo_senti-la_na_pele",
                                  std::string sender = "Nanika <no-reply@vault.example.test>",
                                  std::string instance_url = "https://vault.example.test:8443/")
        : EmailService("Eu_amo_senti-la_na_pele", validation_key,
                       std::move(sender), std::move(instance_url)) {}

    mutable cpr::Response post_response;
    mutable cpr::Response get_response;
    mutable nlohmann::json post_payload;
    mutable int get_calls = 0;

protected:
    cpr::Response make_post_request(const std::string&,
                                    const cpr::Header&,
                                    const cpr::Body& body) const override {
        post_payload = nlohmann::json::parse(body.str());
        return post_response;
    }

    cpr::Response make_get_request(const std::string&) const override {
        ++get_calls;
        return get_response;
    }
};

TEST_CASE("EmailService - Envio e Validacao sem HTTP real", "[email][service]") {
    MockEmailServiceUnit service;

    SECTION("Disparo de E-mail - Sucesso (HTTP 200)") {
        service.post_response = cpr::Response{};
        service.post_response.error = cpr::Error{};
        service.post_response.error.code = cpr::ErrorCode::OK;
        service.post_response.status_code = 200;

        REQUIRE(service.send_verification_email("user@test.com", "ação&'") == true);
        REQUIRE(service.post_payload.at("from") == "Nanika <no-reply@vault.example.test>");
        REQUIRE(service.post_payload.at("to") == "user@test.com");
        REQUIRE(service.post_payload.at("html").get<std::string>().find(
            "href='https://vault.example.test:8443/verify?token=a%C3%A7%C3%A3o%26%27'") != std::string::npos);
    }

    SECTION("Origem inválida é recusada antes de enviar") {
        for (const char* url : {"ftp://vault.example.test", "https://vault.example.test:65536",
                               "https://vault.example.test/path", "https://vault.example.test?x=1",
                               "https://vault.example.test#fragment", "https://user@vault.example.test",
                               "https://vault.example.test' onclick='x"}) {
            CAPTURE(url);
            REQUIRE_THROWS_AS(MockEmailServiceUnit("validation", "no-reply@example.test", url),
                              std::invalid_argument);
        }
    }

    SECTION("Configuração incompleta impede a chamada ao provedor") {
        MockEmailServiceUnit missing_sender("validation", "", "https://vault.example.test");
        REQUIRE_FALSE(missing_sender.send_verification_email("user@test.com", "token123"));
        REQUIRE(missing_sender.post_payload.is_null());
    }

    SECTION("Disparo de E-mail - Falha de API (HTTP 401)") {
        service.post_response = cpr::Response{};
        service.post_response.error = cpr::Error{};
        service.post_response.error.code = cpr::ErrorCode::OK;
        service.post_response.status_code = 401;
        service.post_response.text = "unauthorized";

        REQUIRE(service.send_verification_email("user@test.com", "token123") == false);
    }

    SECTION("Disparo de E-mail - Falha de API (HTTP 500)") {
        service.post_response = cpr::Response{};
        service.post_response.error = cpr::Error{};
        service.post_response.error.code = cpr::ErrorCode::OK;
        service.post_response.status_code = 500;
        service.post_response.text = "server error";

        REQUIRE(service.send_verification_email("user@test.com", "token123") == false);
    }

    SECTION("Chave vazia evita a requisicao externa") {
        MockEmailServiceUnit no_key("");
        no_key.get_response = service.get_response;
        REQUIRE(no_key.validate_email_via_api("user@gmail.com") == EmailValidationResult::Unavailable);
        REQUIRE(no_key.get_calls == 0);
    }
}
