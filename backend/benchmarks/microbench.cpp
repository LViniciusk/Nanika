// Microbenchmark das rotas críticas do backend Nanika.
//
// Não depende de Catch2: mede primitivas usadas em produção (pepper BLAKE2b,
// Argon2id via libsodium, JWT HS256, JSON e I/O de chunks) e imprime uma
// tabela legível + JSON opcional para o relatório.
//
// Build:
//   cmake -S backend -B build -DBUILD_MICROBENCHMARKS=ON -DBUILD_TESTS=OFF
//   cmake --build build --target nanika_microbench -j
// Uso:
//   ./build/nanika_microbench [--json resultados.json] [--scale 1.0]

#include <crow_all.h>

#include <jwt-cpp/jwt.h>
#include <sodium.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <mutex>
#include <numeric>
#include <random>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "infrastructure/storage/FileChunker.hpp"

namespace {

using Clock = std::chrono::steady_clock;

struct Stats {
    std::string name;
    std::string notes;
    std::vector<double> samples_us;
    double wall_seconds = 0.0;

    double mean_us() const {
        if (samples_us.empty()) return 0.0;
        return std::accumulate(samples_us.begin(), samples_us.end(), 0.0) /
               static_cast<double>(samples_us.size());
    }

    double percentile_us(double p) const {
        if (samples_us.empty()) return 0.0;
        std::vector<double> ordered = samples_us;
        std::sort(ordered.begin(), ordered.end());
        const size_t idx = std::min(
            ordered.size() - 1,
            static_cast<size_t>(std::ceil(p / 100.0 * static_cast<double>(ordered.size()))) - 1);
        return ordered[idx];
    }

    double ops_per_second() const {
        if (wall_seconds <= 0.0) return 0.0;
        return static_cast<double>(samples_us.size()) / wall_seconds;
    }

    double throughput_mb_s(double bytes_per_op) const {
        return ops_per_second() * bytes_per_op / (1024.0 * 1024.0);
    }
};

std::vector<Stats> g_results;

template <typename Fn>
Stats measure(const std::string& name, int iterations, Fn&& fn,
              const std::string& notes = "", int warmup = 1) {
    for (int i = 0; i < warmup; ++i) fn();

    Stats stats;
    stats.name = name;
    stats.notes = notes;
    stats.samples_us.reserve(static_cast<size_t>(iterations));

    const auto started = Clock::now();
    for (int i = 0; i < iterations; ++i) {
        const auto t0 = Clock::now();
        fn();
        const auto t1 = Clock::now();
        stats.samples_us.push_back(
            std::chrono::duration<double, std::micro>(t1 - t0).count());
    }
    stats.wall_seconds = std::chrono::duration<double>(Clock::now() - started).count();
    g_results.push_back(stats);

    std::cout << std::left << std::setw(34) << name << std::right
              << std::setw(10) << stats.samples_us.size()
              << std::setw(12) << std::fixed << std::setprecision(2) << stats.mean_us()
              << std::setw(12) << stats.percentile_us(50)
              << std::setw(12) << stats.percentile_us(95)
              << std::setw(12) << stats.percentile_us(99)
              << std::setw(14) << std::setprecision(0) << stats.ops_per_second()
              << "  " << notes << "\n";
    return stats;
}

template <typename Fn>
Stats measure_parallel(const std::string& name, int threads, int iterations_per_thread,
                       Fn&& fn, const std::string& notes = "") {
    std::vector<double> samples;
    samples.reserve(static_cast<size_t>(threads * iterations_per_thread));
    std::mutex samples_mutex;

    const auto started = Clock::now();
    std::vector<std::thread> workers;
    workers.reserve(static_cast<size_t>(threads));
    for (int thread = 0; thread < threads; ++thread) {
        workers.emplace_back([&, thread] {
            for (int iteration = 0; iteration < iterations_per_thread; ++iteration) {
                const auto t0 = Clock::now();
                fn(thread, iteration);
                const auto t1 = Clock::now();
                const double micros =
                    std::chrono::duration<double, std::micro>(t1 - t0).count();
                std::lock_guard<std::mutex> lock(samples_mutex);
                samples.push_back(micros);
            }
        });
    }
    for (auto& worker : workers) worker.join();

    Stats stats;
    stats.name = name;
    stats.notes = notes;
    stats.samples_us = std::move(samples);
    stats.wall_seconds = std::chrono::duration<double>(Clock::now() - started).count();
    g_results.push_back(stats);

    std::cout << std::left << std::setw(34) << name << std::right
              << std::setw(10) << stats.samples_us.size()
              << std::setw(12) << std::fixed << std::setprecision(2) << stats.mean_us()
              << std::setw(12) << stats.percentile_us(50)
              << std::setw(12) << stats.percentile_us(95)
              << std::setw(12) << stats.percentile_us(99)
              << std::setw(14) << std::setprecision(0) << stats.ops_per_second()
              << "  " << notes << "\n";
    return stats;
}

std::string apply_pepper(const std::string& password, const std::string& pepper) {
    unsigned char pre_hash[crypto_generichash_BYTES];
    if (crypto_generichash(pre_hash, sizeof(pre_hash),
                           reinterpret_cast<const unsigned char*>(password.data()),
                           password.size(),
                           reinterpret_cast<const unsigned char*>(pepper.data()),
                           pepper.size()) != 0) {
        throw std::runtime_error("crypto_generichash failed");
    }
    std::string hex(crypto_generichash_BYTES * 2 + 1, '\0');
    sodium_bin2hex(hex.data(), hex.size(), pre_hash, sizeof(pre_hash));
    hex.resize(crypto_generichash_BYTES * 2);
    sodium_memzero(pre_hash, sizeof(pre_hash));
    return hex;
}

std::string hash_password(const std::string& peppered) {
    char hashed[crypto_pwhash_STRBYTES];
    if (crypto_pwhash_str(hashed, peppered.c_str(), peppered.size(),
                          crypto_pwhash_OPSLIMIT_INTERACTIVE,
                          crypto_pwhash_MEMLIMIT_INTERACTIVE) != 0) {
        throw std::runtime_error("crypto_pwhash_str failed");
    }
    return std::string(hashed);
}

std::string hash_password_moderate(const std::string& peppered) {
    char hashed[crypto_pwhash_STRBYTES];
    if (crypto_pwhash_str(hashed, peppered.c_str(), peppered.size(),
                          crypto_pwhash_OPSLIMIT_MODERATE,
                          crypto_pwhash_MEMLIMIT_MODERATE) != 0) {
        throw std::runtime_error("crypto_pwhash_str moderate failed");
    }
    return std::string(hashed);
}

std::string make_token(const std::string& secret, const std::string& name = "Benchmark User") {
    const auto now = std::chrono::system_clock::now();
    return jwt::create()
        .set_type("JWT")
        .set_issued_at(now)
        .set_expires_at(now + std::chrono::hours(24))
        .set_payload_claim("user_id", jwt::claim(std::string("123")))
        .set_payload_claim("tver", jwt::claim(std::string("1")))
        .set_payload_claim("jti", jwt::claim(std::string("aB3xY9z")))
        .set_payload_claim("is_vault_initialized", jwt::claim(std::string("true")))
        .set_payload_claim("email", jwt::claim(std::string("bench@nanika.local")))
        .set_payload_claim("name", jwt::claim(name))
        .set_payload_claim("picture", jwt::claim(std::string("https://example.com/a.png")))
        .sign(jwt::algorithm::hs256{secret});
}

std::string build_tree_json(size_t files) {
    crow::json::wvalue root;
    root["folders"] = crow::json::wvalue::list();
    root["files"] = crow::json::wvalue::list();
    for (size_t i = 0; i < files; ++i) {
        crow::json::wvalue file;
        file["id"] = static_cast<int>(i);
        file["folder_id"] = crow::json::wvalue(nullptr);
        file["encrypted_name"] = std::string(44, 'A');
        file["size_bytes"] = static_cast<int64_t>(1024 * 1024);
        file["encrypted_fdk"] = std::string(64, 'B');
        file["storage_provider"] = "local";
        file["is_hidden"] = false;
        root["files"][i] = std::move(file);
    }
    return root.dump();
}

std::string random_bytes(size_t size) {
    std::string data(size, '\0');
    std::mt19937 rng(1234);
    std::uniform_int_distribution<int> dist(0, 255);
    for (auto& ch : data) ch = static_cast<char>(dist(rng));
    return data;
}

std::string escape_json(const std::string& value) {
    std::string out;
    out.reserve(value.size() + 8);
    for (char ch : value) {
        switch (ch) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default: out += ch;
        }
    }
    return out;
}

void write_report(const std::string& path, const std::string& storage_path) {
    std::ofstream out(path);
    if (!out) throw std::runtime_error("cannot open report file: " + path);
    out << "{\n";
    const std::time_t now = std::time(nullptr);
    char timestamp[32] = {};
    std::strftime(timestamp, sizeof(timestamp), "%Y-%m-%dT%H:%M:%SZ", std::gmtime(&now));
    out << "  \"generated_at\": \"" << timestamp << "\",\n";
    out << "  \"cpu_threads\": " << std::thread::hardware_concurrency() << ",\n";
    out << "  \"storage_path\": \"" << escape_json(storage_path) << "\",\n";
    out << "  \"libsodium\": \"" << sodium_version_string() << "\",\n";
    out << "  \"crypto_pwhash_interactive_ops\": " << crypto_pwhash_OPSLIMIT_INTERACTIVE << ",\n";
    out << "  \"crypto_pwhash_interactive_mem\": " << crypto_pwhash_MEMLIMIT_INTERACTIVE << ",\n";
    out << "  \"results\": [\n";
    for (size_t i = 0; i < g_results.size(); ++i) {
        const auto& s = g_results[i];
        out << "    {\"name\": \"" << escape_json(s.name) << "\""
            << ", \"notes\": \"" << escape_json(s.notes) << "\""
            << ", \"iterations\": " << s.samples_us.size()
            << ", \"wall_seconds\": " << std::fixed << std::setprecision(6) << s.wall_seconds
            << ", \"ops_per_second\": " << std::setprecision(2) << s.ops_per_second()
            << ", \"mean_us\": " << s.mean_us()
            << ", \"p50_us\": " << s.percentile_us(50)
            << ", \"p95_us\": " << s.percentile_us(95)
            << ", \"p99_us\": " << s.percentile_us(99)
            << ", \"min_us\": " << s.percentile_us(0)
            << ", \"max_us\": " << s.percentile_us(100)
            << "}" << (i + 1 == g_results.size() ? "" : ",") << "\n";
    }
    out << "  ]\n}\n";
}

}  // namespace

int main(int argc, char** argv) {
    double scale = 1.0;
    std::string json_path;
    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        if (arg == "--json" && i + 1 < argc) {
            json_path = argv[++i];
        } else if (arg == "--scale" && i + 1 < argc) {
            scale = std::max(0.05, std::atof(argv[++i]));
        } else {
            std::cerr << "uso: " << argv[0] << " [--json relatorio.json] [--scale 1.0]\n";
            return 2;
        }
    }

    if (sodium_init() < 0) {
        std::cerr << "sodium_init falhou\n";
        return 1;
    }

    const auto scaled = [scale](int base) {
        return std::max(1, static_cast<int>(std::llround(static_cast<double>(base) * scale)));
    };

    const auto storage_path = std::filesystem::path("/tmp/opencode/nanika_microbench_storage");
    std::filesystem::remove_all(storage_path);
    std::filesystem::create_directories(storage_path);

    std::cout << "Nanika microbenchmark — libsodium " << sodium_version_string()
              << ", threads=" << std::thread::hardware_concurrency()
              << ", scale=" << scale << "\n";
    std::cout << std::left << std::setw(34) << "cenário" << std::right
              << std::setw(10) << "n"
              << std::setw(12) << "média μs"
              << std::setw(12) << "p50 μs"
              << std::setw(12) << "p95 μs"
              << std::setw(12) << "p99 μs"
              << std::setw(14) << "ops/s" << "\n";
    std::cout << std::string(118, '-') << "\n";

    // ------------------------------------------------------------------
    // 1. Pepper (BLAKE2b) — executado em todo hash e verificação.
    // ------------------------------------------------------------------
    const std::string pepper(32, 'p');
    const std::string password8 = "Senha123!";
    const std::string password64(64, 'x');
    const std::string password1k(1024, 'y');

    measure("blake2b_pepper_8B", scaled(200000),
            [&] { apply_pepper(password8, pepper); }, "crypto_generichash");
    measure("blake2b_pepper_64B", scaled(200000),
            [&] { apply_pepper(password64, pepper); }, "crypto_generichash");
    measure("blake2b_pepper_1KB", scaled(100000),
            [&] { apply_pepper(password1k, pepper); }, "crypto_generichash");

    unsigned char digest[crypto_generichash_BYTES] = {};
    char hex_buffer[crypto_generichash_BYTES * 2 + 1] = {};
    measure("sodium_bin2hex_32B", scaled(200000),
            [&] { sodium_bin2hex(hex_buffer, sizeof(hex_buffer), digest, sizeof(digest)); },
            "hex encoding");
    unsigned char random_buffer[32] = {};
    measure("randombytes_32B", scaled(200000),
            [&] { randombytes_buf(random_buffer, sizeof(random_buffer)); },
            "CSPRNG");

    // ------------------------------------------------------------------
    // 2. Argon2id (crypto_pwhash_str / verify) — login e registro.
    // ------------------------------------------------------------------
    const std::string peppered = apply_pepper(password8, pepper);
    std::string stored_hash;
    measure("argon2id_hash_interactive", scaled(5),
            [&] { stored_hash = hash_password(peppered); },
            "OPSLIMIT_INTERACTIVE", 1);
    measure("argon2id_verify_interactive", scaled(5),
            [&] {
                if (crypto_pwhash_str_verify(stored_hash.c_str(), peppered.c_str(),
                                             peppered.size()) != 0) {
                    throw std::runtime_error("verify failed");
                }
            },
            "crypto_pwhash_str_verify", 1);
    measure("argon2id_verify_wrong_password", scaled(5),
            [&] {
                if (crypto_pwhash_str_verify(stored_hash.c_str(), "senha-errada",
                                             sizeof("senha-errada") - 1) == 0) {
                    throw std::runtime_error("wrong password accepted");
                }
            },
            "tempo constante", 1);
    measure("argon2id_hash_moderate", scaled(3),
            [&] { (void)hash_password_moderate(peppered); },
            "OPSLIMIT_MODERATE", 1);

    // ------------------------------------------------------------------
    // 3. JWT HS256 — emissão e validação por request autenticada.
    // ------------------------------------------------------------------
    const std::string jwt_secret(64, 's');
    std::string token;
    measure("jwt_hs256_sign", scaled(100000),
            [&] { token = make_token(jwt_secret); }, "jwt::create");
    measure("jwt_hs256_verify", scaled(100000),
            [&] {
                auto verifier = jwt::verify()
                    .allow_algorithm(jwt::algorithm::hs256{jwt_secret})
                    .with_type("JWT");
                auto decoded = jwt::decode(token);
                verifier.verify(decoded);
                if (decoded.get_payload_claim("user_id").as_string() != "123") {
                    throw std::runtime_error("claim mismatch");
                }
            },
            "decode+verify+claim", 1);

    const std::string large_name(1024, 'n');
    std::string large_token;
    measure("jwt_hs256_sign_1KB_claim", scaled(50000),
            [&] { large_token = make_token(jwt_secret, large_name); }, "claim name 1KB");
    measure("jwt_hs256_verify_1KB_claim", scaled(50000),
            [&] {
                auto verifier = jwt::verify()
                    .allow_algorithm(jwt::algorithm::hs256{jwt_secret})
                    .with_type("JWT");
                auto decoded = jwt::decode(large_token);
                verifier.verify(decoded);
            },
            "decode+verify", 1);

    // ------------------------------------------------------------------
    // 4. JSON — listagem de arquivos (4, 50, 500 e 4000 itens).
    // ------------------------------------------------------------------
    const std::string tree4 = build_tree_json(4);
    const std::string tree50 = build_tree_json(50);
    const std::string tree500 = build_tree_json(500);
    const std::string tree4000 = build_tree_json(4000);
    measure("json_parse_tree_4", scaled(50000),
            [&] {
                auto parsed = crow::json::load(tree4);
                if (!parsed) throw std::runtime_error("parse failed");
            },
            std::to_string(tree4.size()) + " bytes", 10);
    measure("json_parse_tree_50", scaled(20000),
            [&] {
                auto parsed = crow::json::load(tree50);
                if (!parsed) throw std::runtime_error("parse failed");
            },
            std::to_string(tree50.size()) + " bytes", 10);
    measure("json_parse_tree_500", scaled(5000),
            [&] {
                auto parsed = crow::json::load(tree500);
                if (!parsed) throw std::runtime_error("parse failed");
            },
            std::to_string(tree500.size()) + " bytes", 10);
    measure("json_parse_tree_4000", scaled(500),
            [&] {
                auto parsed = crow::json::load(tree4000);
                if (!parsed) throw std::runtime_error("parse failed");
            },
            std::to_string(tree4000.size()) + " bytes", 5);
    measure("json_dump_tree_50", scaled(20000),
            [&] {
                auto parsed = crow::json::load(tree50);
                crow::json::wvalue value(parsed);
                (void)value.dump();
            },
            "parse+wvalue+dump", 10);

    // ------------------------------------------------------------------
    // 5. FileChunker — escrita/leitura de chunks (caminho de upload/download).
    // ------------------------------------------------------------------
    FileChunker chunker(storage_path.string());
    const std::string chunk4mb = random_bytes(4 * 1024 * 1024);
    const std::string chunk64kb = chunk4mb.substr(0, 64 * 1024);

    uint64_t next_id = 1;
    const Stats write_4mb = measure("chunk_write_4MB", scaled(40),
            [&] {
                const uint64_t id = next_id++;
                if (!chunker.write_chunk(id, 0, chunk4mb)) {
                    throw std::runtime_error("write_chunk failed");
                }
            },
            "open+seek+write+flush+close", 1);

    // Arquivo de 32MB em 8 chunks sequenciais.
    const uint64_t multi_id = 900000;
    const auto multi_started = Clock::now();
    for (int i = 0; i < 8; ++i) {
        if (!chunker.write_chunk(multi_id, i, chunk4mb)) {
            throw std::runtime_error("multi write failed");
        }
    }
    const double multi_seconds =
        std::chrono::duration<double>(Clock::now() - multi_started).count();
    std::cout << std::left << std::setw(34) << "chunk_write_32MB_8chunks" << std::right
              << std::setw(10) << 8
              << std::setw(12) << std::fixed << std::setprecision(2)
              << (multi_seconds * 1e6 / 8.0)
              << std::setw(12) << "-" << std::setw(12) << "-" << std::setw(12) << "-"
              << std::setw(14) << std::setprecision(0) << (8.0 / multi_seconds)
              << "  sequencial\n";

    // 4MB completo (limite do download síncrono).
    const uint64_t single_id = 900001;
    if (!chunker.write_chunk(single_id, 0, chunk4mb)) {
        throw std::runtime_error("single write failed");
    }
    measure("chunk_read_entire_4MB", scaled(50),
            [&] {
                const auto data = chunker.read_entire_file(single_id);
                if (data.size() != chunk4mb.size()) {
                    throw std::runtime_error("size mismatch");
                }
            },
            "read_entire_file", 2);
    const Stats read_32mb = measure("chunk_read_entire_32MB", scaled(10),
            [&] {
                const auto data = chunker.read_entire_file(multi_id);
                if (data.size() != 32u * 1024u * 1024u) {
                    throw std::runtime_error("size mismatch");
                }
            },
            "read_entire_file", 1);

    const std::string chunk1mb = chunk4mb.substr(0, 1024 * 1024);
    const uint64_t single_64kb = 900002;
    const uint64_t single_1mb = 900003;
    if (!chunker.write_chunk(single_64kb, 0, chunk64kb) ||
        !chunker.write_chunk(single_1mb, 0, chunk1mb)) {
        throw std::runtime_error("size sweep write failed");
    }
    measure("chunk_read_entire_64KB", scaled(500),
            [&] {
                if (chunker.read_entire_file(single_64kb).size() != chunk64kb.size()) {
                    throw std::runtime_error("size mismatch");
                }
            },
            "read_entire_file", 5);
    measure("chunk_read_entire_1MB", scaled(200),
            [&] {
                if (chunker.read_entire_file(single_1mb).size() != chunk1mb.size()) {
                    throw std::runtime_error("size mismatch");
                }
            },
            "read_entire_file", 2);

    std::mt19937 offset_rng(42);
    for (const size_t portion : {size_t{4} * 1024, size_t{64} * 1024,
                                 size_t{1024} * 1024, size_t{4} * 1024 * 1024}) {
        std::uniform_int_distribution<size_t> dist(
            0, 32u * 1024u * 1024u - portion);
        const std::string label =
            std::to_string(portion / 1024) + "KB";
        measure("chunk_read_portion_" + label, scaled(portion >= 1024 * 1024 ? 500 : 2000),
                [&] {
                    const auto data = chunker.read_file_portion(
                        multi_id, dist(offset_rng), portion);
                    if (data.size() != portion) {
                        throw std::runtime_error("size mismatch");
                    }
                },
                "offset aleatório", 5);
    }

    const uint64_t move_id = 910000;
    measure("move_chunk_write_4MB", scaled(20),
            [&] {
                if (!chunker.write_move_chunk(move_id, 0, chunk4mb)) {
                    throw std::runtime_error("write_move_chunk failed");
                }
            },
            "staging de storage move", 2);
    measure("move_chunk_promote_4MB", scaled(10),
            [&] {
                const uint64_t id = next_id++;
                if (!chunker.write_move_chunk(move_id, 0, chunk4mb)) {
                    throw std::runtime_error("write_move_chunk failed");
                }
                chunker.promote_move_file(move_id, id);
            },
            "write+rename", 2);

    measure_parallel("chunk_write_4MB_parallel_4x", 4, scaled(10),
                     [&](int thread, int iteration) {
                         const uint64_t id = 970000u +
                             static_cast<uint64_t>(thread) * 1000u +
                             static_cast<uint64_t>(iteration);
                         if (!chunker.write_chunk(id, 0, chunk4mb)) {
                             throw std::runtime_error("parallel write failed");
                         }
                     },
                     "4 threads, 10 chunks cada");

    for (uint64_t i = 0; i < 1000; ++i) {
        if (!chunker.write_chunk(980000 + i, 0, chunk64kb.substr(0, 1024))) {
            throw std::runtime_error("snapshot setup failed");
        }
    }
    measure("snapshot_canonical_files_1000", scaled(50),
            [&] {
                const auto files = chunker.snapshot_canonical_files();
                if (files.size() < 1000) {
                    throw std::runtime_error("snapshot missing files");
                }
            },
            "scan de diretório (GC)", 5);

    std::filesystem::remove_all(storage_path);

    std::cout << std::string(118, '-') << "\n";
    std::cout << "chunk_write_4MB: "
              << write_4mb.throughput_mb_s(4.0 * 1024 * 1024)
              << " MB/s de escrita; chunk_read_entire_32MB: "
              << read_32mb.throughput_mb_s(32.0 * 1024 * 1024)
              << " MB/s de leitura\n";

    if (!json_path.empty()) {
        write_report(json_path, storage_path.string());
        std::cout << "JSON: " << json_path << "\n";
    }
    return 0;
}
