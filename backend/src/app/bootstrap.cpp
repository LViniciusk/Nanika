#include "app/bootstrap.hpp"

#include "app/ApiRouter.hpp"
#include "app/DeploymentConfig.hpp"
#include "infrastructure/database/DatabaseMigration.hpp"
#include "infrastructure/database/DatabasePool.hpp"
#include "modules/auth/AuthService.hpp"
#include "modules/drive/FolderManager.hpp"
#include "modules/drive/FileManager.hpp"
#include "infrastructure/storage/GarbageCollector.hpp"
#include "middlewares/RateLimitMiddleware.hpp"
#include "infrastructure/storage/FileChunker.hpp"
#include "infrastructure/google_drive/GoogleDriveService.hpp"
#include "modules/kasumi/KasumiVaultService.hpp"
#include "modules/pubshare/PubshareManager.hpp"
#include "utils.hpp"
#include <csignal>
#include <crow_all.h>
#include <iostream>
#include <fstream>
#include <cmath>
#include <optional>
#include <sodium.h>
#include <openssl/provider.h>
#include <openssl/crypto.h>
#include "middlewares/CustomCorsMiddleware.hpp"
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

int nanika::app::check_schema() {
    try {
        DatabasePool pool(1, DotEnv::get_secure_conn_string());
        return DatabaseMigration::is_compatible(pool) ? 0 : 1;
    } catch (const std::exception&) {
        std::cerr << "[DB] Não foi possível verificar a identidade do schema.\n";
        return 1;
    }
}

int nanika::app::run() {
    std::string bind_address;
    DeploymentConfig deployment_config;
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
    std::optional<Ap06LocalRuntime::Config> ap06_config;
#endif
    try {
        bind_address = DotEnv::get_bind_address();
        deployment_config = DeploymentConfig::from_environment();
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
        ap06_config = Ap06LocalRuntime::from_environment(bind_address, DotEnv::get_storage_path());
#endif
    } catch (const std::invalid_argument& err) {
        std::cerr << "[FATAL] Invalid deployment configuration (" << err.what() << ").\n";
        return 1;
    } catch (const std::exception&) {
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
        std::cerr << "[FATAL] AP06_LOCAL_RUNTIME_INVALID\n";
#else
        std::cerr << "[FATAL] Invalid NANIKA_BIND_ADDRESS; expected 0.0.0.0 or 127.0.0.1.\n";
#endif
        return 1;
    }
    std::cout << "[Config] deployment_mode="
              << (deployment_config.capabilities.is_self_hosted() ? "self-hosted" : "public")
              << " local_uploads="
              << (deployment_config.capabilities.local_storage.uploads_enabled ? "true" : "false")
              << " pubshare_enabled="
              << (deployment_config.capabilities.pubshare_enabled ? "true" : "false")
              << "\n";

    if (sodium_init() == -1) {
        std::cerr << "[FATAL] libsodium nao pode ser inicializada.\n";
        return 1;
    }

    // Inicialização manual do provedor OpenSSL para jwt-cpp / verificação RSA no Windows.
    OSSL_PROVIDER* prov_def = OSSL_PROVIDER_load(nullptr, "default");


    std::string conn_str = DotEnv::get_secure_conn_string();
    std::string pepper = DotEnv::get_pepper();
    std::string jwt_secret = DotEnv::get_jwt_secret();
    std::string storage_path = DotEnv::get_storage_path();
    std::string resend_api_key = DotEnv::get_resend_api_key();
    std::string email_validation_api_key = DotEnv::get_email_validation_api_key();

    std::optional<AuthService> auth_service;
    try {
        auth_service.emplace(pepper, jwt_secret, resend_api_key, email_validation_api_key);
    } catch (const std::exception& err) {
        std::cerr << "[FATAL] Configuração de autenticação inválida (" << err.what() << ").\n";
        if (prov_def) OSSL_PROVIDER_unload(prov_def);
        return 1;
    }
    auto& auth = *auth_service;

    const unsigned hw_cores = std::max(1u, std::thread::hardware_concurrency());
    unsigned http_threads = std::max(4u, std::min(16u, hw_cores * 2u));
    try {
        const auto configured_threads = Utils::get().get_var("NANIKA_HTTP_THREADS", "");
        if (!configured_threads.empty()) {
            const int parsed = std::stoi(configured_threads);
            if (parsed >= 1 && parsed <= 64) {
                http_threads = static_cast<unsigned>(parsed);
            }
        }
    } catch (...) {}

    // Pool configurável: dimensionado para concorrência HTTP + GC + folga.
    size_t db_pool_size = std::max<size_t>(16u, std::min<size_t>(64u, static_cast<size_t>(http_threads) + 8u));
    try {
        const auto configured_pool = Utils::get().get_var("NANIKA_DB_POOL_SIZE", "");
        if (!configured_pool.empty()) {
            const int configured = std::stoi(configured_pool);
            if (configured >= 2 && configured <= 64) {
                db_pool_size = static_cast<size_t>(configured);
            }
        }
    } catch (...) {}
    int db_acquire_timeout_ms = 5000;
    try {
        const int configured = std::stoi(
            Utils::get().get_var("NANIKA_DB_ACQUIRE_TIMEOUT_MS", "5000"));
        if (configured >= 100 && configured <= 60000) {
            db_acquire_timeout_ms = configured;
        }
    } catch (...) {
        db_acquire_timeout_ms = 5000;
    }
    std::cout << "[Server] http_threads=" << http_threads
              << " db_pool_size=" << db_pool_size
              << " acquire_timeout_ms=" << db_acquire_timeout_ms << "\n";

    DatabasePool pool(db_pool_size, conn_str, db_acquire_timeout_ms);
    DatabasePool gc_pool(2, conn_str, db_acquire_timeout_ms);
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
    std::optional<Ap06LocalRuntime> ap06_runtime;
    try {
        ap06_runtime = Ap06LocalRuntime::verify(*ap06_config, pool);
    } catch (const std::exception&) {
        std::cerr << "[FATAL] AP06_LOCAL_RUNTIME_INVALID\n";
        if (prov_def) OSSL_PROVIDER_unload(prov_def);
        return 1;
    }
#endif
    if (!DatabaseMigration::run(pool)) {
        std::cerr << "[FATAL] Schema do banco incompatível ou migração inicial falhou. Servidor não será iniciado.\n";
        if (prov_def) OSSL_PROVIDER_unload(prov_def);
        return 1;
    }



    FolderManager folder_mgr(pool);
    FileManager file_mgr(pool, deployment_config.capabilities.local_storage);
    FileChunker chunker(storage_path);
    GoogleDriveService gdrive(pool);

    // Garbage Collector: pool dedicado e primeira limpeza em background, sem
    // atrasar o início do servidor.
    std::unique_ptr<PubshareManager> pubshare;
    if (deployment_config.capabilities.pubshare_enabled) {
        pubshare = std::make_unique<PubshareManager>(pool);
    }
    // Keep periodic retention and outbox recovery out of HTTP handlers, including
    // on instances without incoming traffic. Stop before destroying the manager.
    std::jthread pubshare_cleanup;
    if (pubshare && pubshare->is_enabled()) {
        pubshare_cleanup = std::jthread([&](std::stop_token stop) {
            std::condition_variable_any wake;
            std::mutex mutex;
            std::unique_lock lock(mutex);
            while (!stop.stop_requested()) {
                try {
                    pubshare->run_cleanup();
                } catch (const std::exception&) {
                    std::cerr << "[Pubshare] Falha no ciclo de limpeza.\n";
                }
                wake.wait_for(lock, stop, std::chrono::minutes(5), [] { return false; });
            }
        });
    }
    std::unique_ptr<KasumiVaultService> kasumi_vault;
    if (deployment_config.capabilities.kasumi_vault_routes_enabled) {
        kasumi_vault = std::make_unique<KasumiVaultService>(
            pool, deployment_config.capabilities.kasumi_sa_key_file);
        std::cout << "[Config] kasumi_sa_configured="
                  << (kasumi_vault->is_configured() ? "true" : "false") << "\n";
    }

    std::jthread kasumi_warmup;
    if (kasumi_vault && kasumi_vault->is_configured()) {
        kasumi_warmup = std::jthread([&](std::stop_token stop) {
            while (!stop.stop_requested()) {
                try {
                    kasumi_vault->process_next_warmup(stop);
                } catch (const std::exception&) {
                    // Best effort only. A foreground request can still resolve the object.
                }
            }
        });
    }

    GarbageCollector gc(gc_pool, &chunker, &gdrive);
    std::atomic<bool> gc_running{true};
    std::mutex gc_mutex;
    std::condition_variable gc_cv;
    // Solicita a primeira limpeza imediatamente, mas fora do caminho de boot.
    bool gc_requested = true;

    std::thread gc_thread([&]() {
        std::unique_lock<std::mutex> lock(gc_mutex);
        while (gc_running) {
            lock.unlock();
            std::chrono::milliseconds wait_delay;
            try {
                wait_delay = gc.next_wake_delay();
            } catch (const std::exception& e) {
                std::cerr << "[GC ERROR] Falha ao calcular proximo ciclo: " << e.what() << "\n";
                wait_delay = std::chrono::minutes(1);
            }
            lock.lock();
            if (!gc_running) break;
            if (!gc_requested) {
                gc_cv.wait_for(lock, wait_delay, [&] { return !gc_running || gc_requested; });
            }
            if (!gc_running) break;
            gc_requested = false;
            lock.unlock();
            try {
                gc.run_cleanup();
            } catch (const std::exception& e) {
                std::cerr << "[GC ERROR] Falha no ciclo de limpeza: " << e.what() << "\n";
            }
            lock.lock();
        }
    });

    auto request_gc_cleanup = [&]() {
        {
            std::lock_guard<std::mutex> lock(gc_mutex);
            if (!gc_running) return;
            gc_requested = true;
        }
        gc_cv.notify_one();
    };

    // Configurando Instância do Crow WebServer
    NanikaCrowApp app;
    const bool trust_proxy_headers = DotEnv::trust_proxy_headers();
#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
    app.get_middleware<RateLimitMiddleware>().init_ap06_local(pool, *ap06_runtime);
#else
    app.get_middleware<RateLimitMiddleware>().init(pool, trust_proxy_headers);
#endif

    // Configurando Rotaseador com injeção de dependência
    ApiRouter router(pool, auth, folder_mgr, &file_mgr, &chunker, &gdrive,
                     request_gc_cleanup, trust_proxy_headers, {}, pubshare.get(),
                     deployment_config.capabilities, kasumi_vault.get());

    // Acopla as rotas ao servidor
    router.setup_routes(app);

    std::string metrics_token;
    const auto metrics_token_path = Utils::get().get_var("NANIKA_METRICS_TOKEN_FILE", "");
    if (!metrics_token_path.empty()) {
        std::ifstream token_file(metrics_token_path);
        std::getline(token_file, metrics_token);
        if (metrics_token.size() != 64 || metrics_token.find_first_not_of("0123456789abcdef") != std::string::npos) {
            metrics_token.clear();
            std::cerr << "[Telemetry] Invalid metrics token file. Metrics endpoint disabled.\n";
        }
    }
    const auto trace_endpoint = Utils::get().get_var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "");
    double trace_sample_ratio = 0.1;
    try {
        const double configured = std::stod(Utils::get().get_var("NANIKA_TRACE_SAMPLE_RATIO", "0.1"));
        if (std::isfinite(configured) && configured >= 0 && configured <= 1) trace_sample_ratio = configured;
    } catch (...) {
        // Retain the default sample ratio for invalid configuration.
    }
    NanikaTracing::configure(trace_endpoint, trace_sample_ratio);
    const bool structured_logs = Utils::get().get_var("NANIKA_JSON_LOGS", "false") == "true";
    NanikaTelemetry::configure(!metrics_token.empty() || !trace_endpoint.empty(), structured_logs,
        !metrics_token.empty() && Utils::get().get_var("NANIKA_BROWSER_TELEMETRY", "false") == "true");
    CROW_ROUTE(app, "/metrics")([&metrics_token, &pool](const crow::request& req) {
        if (metrics_token.empty()) return crow::response(404);
        const auto& authorization = req.get_header_value("Authorization");
        if (authorization.size() != metrics_token.size() + 7 || authorization.compare(0, 7, "Bearer ") != 0 ||
            sodium_memcmp(authorization.data() + 7, metrics_token.data(), metrics_token.size()) != 0) {
            return crow::response(404);
        }
        auto metrics = NanikaTelemetry::prometheus_metrics();
        metrics += "# HELP nanika_postgres_pool_available Available connections in the PostgreSQL pool.\n"
            "# TYPE nanika_postgres_pool_available gauge\nnanika_postgres_pool_available "
            + std::to_string(pool.get_available_count()) + '\n';
        crow::response response(std::move(metrics));
        response.set_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        response.set_header("Cache-Control", "no-store");
        return response;
    });

    CROW_ROUTE(app, "/telemetry/browser").methods(crow::HTTPMethod::Post)
    ([](const crow::request& req) {
        if (!NanikaTelemetry::browser_enabled()) return crow::response(404);
        if (req.body.size() > 512) return crow::response(413);
        const auto event = crow::json::load(req.body);
        if (!event || event.t() != crow::json::type::Object || event.size() != 4 ||
            !event.has("signal") || event["signal"].t() != crow::json::type::String ||
            !event.has("view") || event["view"].t() != crow::json::type::String ||
            !event.has("outcome") || event["outcome"].t() != crow::json::type::String ||
            !event.has("duration_ms") || event["duration_ms"].t() != crow::json::type::Number) {
            return crow::response(400);
        }
        const bool accepted = NanikaTelemetry::observe_browser(
            std::string(event["signal"].s()), std::string(event["view"].s()),
            std::string(event["outcome"].s()), event["duration_ms"].d());
        return crow::response(accepted ? 204 : 400);
    });

#ifdef NANIKA_AP06_LOCAL_TEST_SERVER
    CROW_ROUTE(app, "/__ap06/actual-peer")([&](const crow::request& req) {
        crow::response response(200, req.remote_ip_address);
        response.set_header("Cache-Control", "no-store");
        return response;
    });
#endif

    uint16_t port = DotEnv::get_port();

    std::cout << "====================================================\n";
    std::cout << "             Nanika Backend Iniciado\n             ";
    std::cout << "Servidor escutando em: http://" << bind_address << ":" << port << "\n";
    std::cout << "====================================================\n";

    // Crow's access logs include raw URLs and query strings. Keep them disabled
    // whenever the normalized JSON request logs are enabled.
    app.loglevel(!structured_logs && Utils::get().get_var("NANIKA_LOG_LEVEL", "warning") == "info"
                     ? crow::LogLevel::Info
                     : crow::LogLevel::Warning);

    // Acima de 1 MiB o Crow usa um caminho síncrono que escreve em blocos de
    // 16 KiB e segura a thread do io_context. O corpo da resposta já está
    // inteiro em memória e o download máximo é 4 MiB; elevamos o limite para
    // que essas respostas usem um único async_write.
    app.stream_threshold(16 * 1024 * 1024);

    // Roda o servidor na porta configurada usando o pool de threads HTTP dimensionado
    app.bindaddr(bind_address).port(port).concurrency(http_threads).run();
    NanikaTracing::shutdown();




    std::cout << "\n[SERVER] Desligamento iniciado. Parando o Garbage Collector...\n";

    {
        std::lock_guard<std::mutex> lock(gc_mutex);
        gc_running = false;
    }
    gc_cv.notify_all();

    if (gc_thread.joinable()) {
        gc_thread.join();
    }

    std::cout << "[SERVER] Garbage Collector parado com sucesso.\n";
    std::cout << "[SERVER] Fechando conexões com o banco de dados...\n";

    if (pubshare_cleanup.joinable()) {
        pubshare_cleanup.request_stop();
        pubshare_cleanup.join();
    }
    pool.close_all_connections();

    std::cout << "[SERVER] Banco de dados desconectado.\n";

    if (prov_def) OSSL_PROVIDER_unload(prov_def);

    return 0;
}
