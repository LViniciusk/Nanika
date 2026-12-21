#include "PubshareStorage.hpp"
#include "shared/crypto/ScopedMemoryWipe.hpp"

#include <sodium.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <iterator>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <utility>
#include <vector>

namespace {
constexpr std::size_t NONCE_SIZE = 24;
constexpr std::size_t MAC_SIZE = 16;
constexpr std::size_t KEY_SIZE = 32;
constexpr std::size_t MAX_SCRATCH_BYTES = PubshareStorage::CHUNK_SIZE + NONCE_SIZE + MAC_SIZE;
using ChunkHeader = std::array<unsigned char, NONCE_SIZE + MAC_SIZE>;

class ScopedScratchBuffer {
public:
    explicit ScopedScratchBuffer(bool wipe_on_exit = false)
        : buf_(thread_scratch()), wipe_on_exit_(wipe_on_exit) {}

    ~ScopedScratchBuffer() {
        if (wipe_on_exit_ && !buf_.empty()) {
            sodium_memzero(buf_.data(), buf_.size());
        }
        if (buf_.capacity() > MAX_SCRATCH_BYTES) {
            std::vector<unsigned char>().swap(buf_);
        }
    }

    std::vector<unsigned char>& get() { return buf_; }

private:
    static std::vector<unsigned char>& thread_scratch() {
        thread_local std::vector<unsigned char> scratch;
        return scratch;
    }

    std::vector<unsigned char>& buf_;
    bool wipe_on_exit_;
};

template <typename Buffer>
void read_encrypted_chunk(const std::string& path, ChunkHeader& header, Buffer& ciphertext) {
    std::ifstream input(path, std::ios::binary | std::ios::ate);
    if (!input) throw std::runtime_error("NOT_FOUND_ON_DISK");
    const auto end = input.tellg();
    if (end < 0) throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    const auto header_size = static_cast<std::streamoff>(header.size());
    if (end < header_size || end > static_cast<std::streamoff>(MAX_SCRATCH_BYTES)) throw std::runtime_error("PUBSHARE_CHUNK_INVALID");
    ciphertext.resize(static_cast<std::size_t>(end - header_size));
    input.seekg(0, std::ios::beg);
    if (!input.read(reinterpret_cast<char*>(header.data()), header_size) ||
        !input.read(reinterpret_cast<char*>(ciphertext.data()), static_cast<std::streamsize>(ciphertext.size()))) {
        throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    }
}

std::string trim(std::string value) {
    while (!value.empty() && std::isspace(static_cast<unsigned char>(value.back()))) {
        value.pop_back();
    }
    std::size_t begin = 0;
    while (begin < value.size() && std::isspace(static_cast<unsigned char>(value[begin]))) {
        ++begin;
    }
    return value.substr(begin);
}
}  // namespace

PubshareStorage::PubshareStorage(std::string root, std::string master_key_base64)
    : root_(std::move(root)),
      master_key_(master_key_base64.empty() ? std::string() : base64_decode(trim(master_key_base64))) {
    if (sodium_init() < 0) throw std::runtime_error("PUBSHARE_CRYPTO_INIT_FAILED");
    if (!master_key_.empty() && master_key_.size() != KEY_SIZE) {
        throw std::runtime_error("PUBSHARE_MASTER_KEY_INVALID");
    }
    std::filesystem::create_directories(std::filesystem::path(root_) / ".staging");
}

std::string PubshareStorage::chunk_path(uint64_t id, int index) const {
    return (std::filesystem::path(root_) / std::to_string(id) /
            (std::to_string(index) + ".enc")).string();
}

std::string PubshareStorage::thumbnail_path(uint64_t id) const {
    return (std::filesystem::path(root_) / std::to_string(id) / "thumb.enc").string();
}

std::string PubshareStorage::base64_encode(const unsigned char* data, std::size_t size) {
    const std::size_t encoded_size = sodium_base64_encoded_len(size, sodium_base64_VARIANT_ORIGINAL);
    std::string output(encoded_size, '\0');
    sodium_bin2base64(output.data(), output.size(), data, size, sodium_base64_VARIANT_ORIGINAL);
    if (!output.empty() && output.back() == '\0') output.pop_back();
    return output;
}

std::string PubshareStorage::base64_decode(const std::string& value) {
    std::string output(value.size(), '\0');
    std::size_t output_size = 0;
    if (sodium_base642bin(
            reinterpret_cast<unsigned char*>(output.data()), output.size(),
            value.data(), value.size(), nullptr, &output_size, nullptr,
            sodium_base64_VARIANT_ORIGINAL) != 0) {
        throw std::runtime_error("PUBSHARE_KEY_ENCODING_INVALID");
    }
    output.resize(output_size);
    return output;
}

std::string PubshareStorage::generate_wrapped_key() const {
    if (!configured()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    unsigned char fdk[KEY_SIZE];
    unsigned char nonce[NONCE_SIZE];
    randombytes_buf(fdk, sizeof(fdk));
    randombytes_buf(nonce, sizeof(nonce));

    std::string wrapped(NONCE_SIZE + crypto_secretbox_MACBYTES + KEY_SIZE, '\0');
    std::memcpy(wrapped.data(), nonce, NONCE_SIZE);
    if (crypto_secretbox_easy(
            reinterpret_cast<unsigned char*>(wrapped.data()) + NONCE_SIZE,
            fdk, KEY_SIZE, nonce,
            reinterpret_cast<const unsigned char*>(master_key_.data())) != 0) {
        sodium_memzero(fdk, sizeof(fdk));
        throw std::runtime_error("PUBSHARE_KEY_WRAP_FAILED");
    }
    sodium_memzero(fdk, sizeof(fdk));
    return base64_encode(reinterpret_cast<const unsigned char*>(wrapped.data()), wrapped.size());
}

std::string PubshareStorage::unwrap_key(const std::string& wrapped_key) const {
    if (!configured()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    std::array<unsigned char, NONCE_SIZE + crypto_secretbox_MACBYTES + KEY_SIZE> wrapped;
    std::size_t wrapped_size = 0;
    if (sodium_base642bin(wrapped.data(), wrapped.size(), wrapped_key.data(), wrapped_key.size(),
                         nullptr, &wrapped_size, nullptr, sodium_base64_VARIANT_ORIGINAL) != 0) {
        throw std::runtime_error("PUBSHARE_KEY_ENCODING_INVALID");
    }
    if (wrapped_size != wrapped.size()) {
        throw std::runtime_error("PUBSHARE_WRAPPED_KEY_INVALID");
    }
    std::string key(KEY_SIZE, '\0');
    if (crypto_secretbox_open_easy(
            reinterpret_cast<unsigned char*>(key.data()), wrapped.data() + NONCE_SIZE,
            wrapped.size() - NONCE_SIZE, wrapped.data(),
            reinterpret_cast<const unsigned char*>(master_key_.data())) != 0) {
        throw std::runtime_error("PUBSHARE_KEY_UNWRAP_FAILED");
    }
    return key;
}

PubshareStorage::StagedFile::StagedFile(const std::string& root, std::string destination,
                                        std::string_view bytes)
    : destination_(std::move(destination)) {
    std::array<unsigned char, 16> random_suffix;
    randombytes_buf(random_suffix.data(), random_suffix.size());
    char suffix[33];
    sodium_bin2hex(suffix, sizeof(suffix), random_suffix.data(), random_suffix.size());
    temporary_ = (std::filesystem::path(root) / ".staging" / (std::string(".stage-") + suffix + ".tmp")).string();
    std::ofstream out(temporary_, std::ios::binary | std::ios::trunc);
    if (!out) throw std::runtime_error("PUBSHARE_STORAGE_WRITE_FAILED");

    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    out.close();
    if (out) {
        return;
    }
    std::error_code error;
    std::filesystem::remove(temporary_, error);
    throw std::runtime_error("PUBSHARE_STORAGE_WRITE_FAILED");
}

PubshareStorage::StagedFile::~StagedFile() {
    if (temporary_.empty()) return;
    std::error_code error;
    std::filesystem::remove(temporary_, error);
}

void PubshareStorage::StagedFile::publish() {
    std::error_code error;
    std::filesystem::create_directories(std::filesystem::path(destination_).parent_path(), error);
    if (!error) std::filesystem::rename(temporary_, destination_, error);
    if (error) throw std::runtime_error("PUBSHARE_STORAGE_WRITE_FAILED");
    temporary_.clear();
}

std::string PubshareStorage::read_file(const std::string& path) {
    std::ifstream input(path, std::ios::binary | std::ios::ate);
    if (!input) throw std::runtime_error("NOT_FOUND_ON_DISK");
    const auto end_pos = input.tellg();
    if (end_pos < 0) throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    const auto size = static_cast<std::size_t>(end_pos);
    std::string bytes(size, '\0');
    if (size > 0) {
        input.seekg(0, std::ios::beg);
        if (!input.read(bytes.data(), static_cast<std::streamsize>(size))) {
            throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
        }
    }
    return bytes;
}

PubshareStorage::StagedFile PubshareStorage::stage_chunk(
    uint64_t id, int index, const std::string& plaintext, const std::string& wrapped_key) const {
    std::string key = unwrap_key(wrapped_key);
    AuthDetail::ScopedMemoryWipe key_wipe(key);
    ScopedScratchBuffer scratch;
    auto& envelope = scratch.get();
    envelope.resize(NONCE_SIZE + MAC_SIZE + plaintext.size());
    auto* raw = envelope.data();
    randombytes_buf(raw, NONCE_SIZE);
    unsigned char* mac = raw + NONCE_SIZE;
    unsigned char* ciphertext = mac + MAC_SIZE;
    const int rc = crypto_aead_xchacha20poly1305_ietf_encrypt_detached(
        ciphertext, mac, nullptr,
        reinterpret_cast<const unsigned char*>(plaintext.data()), plaintext.size(),
        nullptr, 0, nullptr, raw,
        reinterpret_cast<const unsigned char*>(key.data()));
    if (rc != 0) {
        throw std::runtime_error("PUBSHARE_CHUNK_ENCRYPT_FAILED");
    }

    return StagedFile(
        root_, chunk_path(id, index),
        std::string_view(reinterpret_cast<const char*>(envelope.data()), envelope.size()));
}

std::string PubshareStorage::read_portion(uint64_t id, uint64_t offset, uint64_t length,
                                          const std::string& wrapped_key) const {
    std::string key = unwrap_key(wrapped_key);
    AuthDetail::ScopedMemoryWipe key_wipe(key);
    if (length > std::numeric_limits<uint64_t>::max() - offset) {
        throw std::runtime_error("PUBSHARE_CHUNK_RANGE_INVALID");
    }
    if (length == 0) return {};

    ChunkHeader header;
    const uint64_t end = offset + length;
    const auto first_within = static_cast<std::size_t>(offset % CHUNK_SIZE);
    if (length <= CHUNK_SIZE - first_within) {
        const int index = static_cast<int>(offset / CHUNK_SIZE);
        std::string chunk;
        read_encrypted_chunk(chunk_path(id, index), header, chunk);
        auto* data = reinterpret_cast<unsigned char*>(chunk.data());
        if (crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
                data, nullptr, data, chunk.size(), header.data() + NONCE_SIZE,
                nullptr, 0, header.data(), reinterpret_cast<const unsigned char*>(key.data())) != 0) {
            throw std::runtime_error("PUBSHARE_CHUNK_DECRYPT_FAILED");
        }
        if (first_within >= chunk.size()) throw std::runtime_error("PUBSHARE_CHUNK_RANGE_INVALID");
        const auto take = static_cast<std::size_t>(std::min<uint64_t>(chunk.size() - first_within, length));
        chunk.resize(first_within + take);
        if (first_within != 0) chunk.erase(0, first_within);
        return chunk;
    }

    std::string output;
    output.reserve(static_cast<std::size_t>(length));
    ScopedScratchBuffer scratch(true);
    auto& chunk = scratch.get();
    for (uint64_t cursor = offset; cursor < end;) {
        const int index = static_cast<int>(cursor / CHUNK_SIZE);
        const auto within = static_cast<std::size_t>(cursor % CHUNK_SIZE);
        read_encrypted_chunk(chunk_path(id, index), header, chunk);
        if (crypto_aead_xchacha20poly1305_ietf_decrypt_detached(
                chunk.data(), nullptr, chunk.data(), chunk.size(), header.data() + NONCE_SIZE,
                nullptr, 0, header.data(), reinterpret_cast<const unsigned char*>(key.data())) != 0) {
            throw std::runtime_error("PUBSHARE_CHUNK_DECRYPT_FAILED");
        }
        if (within >= chunk.size()) throw std::runtime_error("PUBSHARE_CHUNK_RANGE_INVALID");
        const auto take = static_cast<std::size_t>(std::min<uint64_t>(chunk.size() - within, end - cursor));
        output.append(reinterpret_cast<const char*>(chunk.data() + within), take);
        cursor += take;
    }
    return output;
}

bool PubshareStorage::has_chunk(uint64_t id, int index) const {
    std::error_code error;
    return std::filesystem::exists(chunk_path(id, index), error);
}

PubshareStorage::StagedFile PubshareStorage::stage_thumbnail(uint64_t id, const std::string& plaintext) const {
    if (!configured()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    std::string envelope(NONCE_SIZE + MAC_SIZE + plaintext.size(), '\0');
    auto* raw = reinterpret_cast<unsigned char*>(envelope.data());
    randombytes_buf(raw, NONCE_SIZE);
    if (crypto_secretbox_easy(
            raw + NONCE_SIZE,
            reinterpret_cast<const unsigned char*>(plaintext.data()), plaintext.size(),
            raw, reinterpret_cast<const unsigned char*>(master_key_.data())) != 0) {
        throw std::runtime_error("PUBSHARE_THUMBNAIL_ENCRYPT_FAILED");
    }

    return StagedFile(root_, thumbnail_path(id), envelope);
}

std::string PubshareStorage::read_thumbnail(uint64_t id) const {
    if (!configured()) throw std::runtime_error("PUBSHARE_ENCRYPTION_NOT_CONFIGURED");
    const std::string envelope = read_file(thumbnail_path(id));
    if (envelope.size() < NONCE_SIZE + MAC_SIZE) {
        throw std::runtime_error("PUBSHARE_THUMBNAIL_INVALID");
    }
    const unsigned char* nonce = reinterpret_cast<const unsigned char*>(envelope.data());
    const unsigned char* ciphertext = nonce + NONCE_SIZE;
    const std::size_t ciphertext_size = envelope.size() - NONCE_SIZE;
    std::string plaintext(ciphertext_size - MAC_SIZE, '\0');
    if (crypto_secretbox_open_easy(
            reinterpret_cast<unsigned char*>(plaintext.data()),
            ciphertext, ciphertext_size, nonce,
            reinterpret_cast<const unsigned char*>(master_key_.data())) != 0) {
        throw std::runtime_error("PUBSHARE_THUMBNAIL_DECRYPT_FAILED");
    }
    return plaintext;
}

bool PubshareStorage::has_thumbnail(uint64_t id) const {
    std::error_code error;
    return std::filesystem::exists(thumbnail_path(id), error);
}

bool PubshareStorage::delete_item(uint64_t id) const {
    std::error_code error;
    // A missing mount must not acknowledge every outstanding delete as successful.
    if (!std::filesystem::is_directory(std::filesystem::path(root_) / ".staging", error)) return false;
    std::filesystem::remove_all(std::filesystem::path(root_) / std::to_string(id), error);
    return !error;
}

void PubshareStorage::remove_stale_stages() const {
    namespace fs = std::filesystem;
    const auto cutoff = fs::file_time_type::clock::now() - std::chrono::hours(2);
    std::error_code ec;
    fs::directory_iterator files(fs::path(root_) / ".staging", ec);
    for (; !ec && files != fs::directory_iterator{}; files.increment(ec)) {
        const auto name = files->path().filename().string();
        if (name.size() != 43 || !name.starts_with(".stage-") || !name.ends_with(".tmp") ||
            name.find_first_not_of("0123456789abcdef", 7) != 39) continue;
        std::error_code stat_error;
        if (files->last_write_time(stat_error) < cutoff && !stat_error)
            fs::remove(files->path(), stat_error);
    }
}
