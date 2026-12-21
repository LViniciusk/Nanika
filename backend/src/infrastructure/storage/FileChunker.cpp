#include "infrastructure/storage/FileChunker.hpp"
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string_view>

#ifndef _WIN32
#include <cerrno>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#else
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace {
bool fsync_chunks_enabled() {
    static const bool enabled = [] {
        const char* value = std::getenv("NANIKA_FSYNC_CHUNKS");
        return value != nullptr && std::string_view(value) == "true";
    }();
    return enabled;
}
}


namespace {
std::optional<uint64_t> parse_decimal_id(std::string_view digits) {
    if (digits.empty()) return std::nullopt;
    uint64_t value = 0;
    for (const char character : digits) {
        if (character < '0' || character > '9') return std::nullopt;
        const uint64_t digit = static_cast<uint64_t>(character - '0');
        if (value > (std::numeric_limits<uint64_t>::max() - digit) / 10) return std::nullopt;
        value = value * 10 + digit;
    }
    return value;
}

std::optional<uint64_t> parse_move_artifact_id(const std::string& name) {
    const auto parse_between = [&name](std::string_view prefix, std::string_view suffix) {
        if (name.size() <= prefix.size() + suffix.size() ||
            name.compare(0, prefix.size(), prefix) != 0 ||
            name.compare(name.size() - suffix.size(), suffix.size(), suffix) != 0) {
            return std::optional<uint64_t>{};
        }
        return parse_decimal_id(std::string_view(name).substr(
            prefix.size(), name.size() - prefix.size() - suffix.size()));
    };

    if (const auto id = parse_between("item-", ".part")) return id;
    if (const auto id = parse_between("cleanup-", ".proxy.dat")) return id;
    return parse_between("cleanup-", ".dat");
}

std::optional<uint64_t> parse_canonical_file_id(const std::string& name) {
    const auto parse_between = [&name](std::string_view suffix) {
        if (name.size() <= suffix.size() ||
            name.compare(name.size() - suffix.size(), suffix.size(), suffix) != 0) {
            return std::optional<uint64_t>{};
        }
        return parse_decimal_id(std::string_view(name).substr(0, name.size() - suffix.size()));
    };

    if (const auto id = parse_between(".proxy.dat")) return id;
    return parse_between(".dat");
}
}

FileChunker::FileChunker(const std::string& temp_file_path)
    : temp_file_path_(temp_file_path) {
    if (!temp_file_path_.empty()) {
        std::error_code ec;
        std::filesystem::create_directories(temp_file_path_, ec);
    }
}


bool FileChunker::validate_chunk_size(size_t chunk_size) const {
    return chunk_size <= MAX_CHUNK_SIZE;
}


namespace {
bool write_region(const std::filesystem::path& path, int index, std::string_view data, bool allow_create) {
    if (index < 0 || data.size() > FileChunker::MAX_CHUNK_SIZE) return false;
    const auto offset = static_cast<uint64_t>(index) * FileChunker::MAX_CHUNK_SIZE;
#ifndef _WIN32
    auto failure = [](int code) {
        if (code == ENOSPC || code == EDQUOT) throw std::runtime_error("STORAGE_FULL");
        return false;
    };
    const int flags = O_WRONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK | (allow_create ? O_CREAT : 0);
    int fd = ::open(path.c_str(), flags, 0600);
    if (fd < 0 && errno == ENOENT && allow_create && !path.parent_path().empty()) {
        std::error_code ec;
        std::filesystem::create_directories(path.parent_path(), ec);
        if (ec) return failure(ec.value());
        fd = ::open(path.c_str(), flags, 0600);
    }
    if (fd < 0) return failure(errno);
    struct stat info {};
    if (::fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_nlink != 1) {
        ::close(fd);
        return false;
    }
    size_t done = 0;
    int error = 0;
    while (done < data.size()) {
        const auto written =
            ::pwrite(fd, data.data() + done, data.size() - done, static_cast<off_t>(offset + done));
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) {
            error = written == 0 ? EIO : errno;
            break;
        }
        done += static_cast<size_t>(written);
    }
    if (!error && fsync_chunks_enabled() && ::fsync(fd) != 0) error = errno;
    if (::close(fd) != 0 && !error) error = errno;
    if (!error && fsync_chunks_enabled()) {
        // Persist the directory entry too. Other writers may have created
        // this inode but may not yet have reached their own fsync.
        const auto dir = path.has_parent_path() ? path.parent_path() : std::filesystem::path(".");
        const int parent = ::open(dir.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (parent < 0) return failure(errno);
        if (::fsync(parent) != 0) error = errno;
        if (::close(parent) != 0 && !error) error = errno;
    }
    return !error || failure(error);
#else
    const auto fd =
        CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                    allow_create ? OPEN_ALWAYS : OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (fd == INVALID_HANDLE_VALUE) return false;
    BY_HANDLE_FILE_INFORMATION info{};
    LARGE_INTEGER pos{};
    pos.QuadPart = static_cast<LONGLONG>(offset);
    DWORD written = 0;
    const bool ok = GetFileInformationByHandle(fd, &info) && info.nNumberOfLinks == 1 &&
                    !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
                    SetFilePointerEx(fd, pos, nullptr, FILE_BEGIN) &&
                    WriteFile(fd, data.data(), static_cast<DWORD>(data.size()), &written, nullptr) &&
                    written == data.size() && (!fsync_chunks_enabled() || FlushFileBuffers(fd));
    const auto code = GetLastError();
    CloseHandle(fd);
    if (!ok && code == ERROR_DISK_FULL) throw std::runtime_error("STORAGE_FULL");
    return ok;
#endif
}

std::string read_region(const std::filesystem::path& path, size_t offset, size_t length) {
    std::string data(length, '\0');
#ifndef _WIN32
    const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) throw std::runtime_error("NOT_FOUND_ON_DISK");
    struct stat info {};
    if (::fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_nlink != 1) {
        ::close(fd);
        throw std::runtime_error("NOT_FOUND_ON_DISK");
    }
    size_t done = 0;
    while (done < length) {
        const auto count = ::pread(fd, data.data() + done, length - done, static_cast<off_t>(offset + done));
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) {
            ::close(fd);
            throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
        }
        if (!count) break;
        done += static_cast<size_t>(count);
    }
    ::close(fd);
    data.resize(done);
#else
    std::ifstream stream(path, std::ios::binary);
    if (!stream.is_open()) throw std::runtime_error("NOT_FOUND_ON_DISK");
    stream.seekg(offset);
    stream.read(data.data(), static_cast<std::streamsize>(length));
    if (stream.fail() && !stream.eof()) throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    data.resize(static_cast<size_t>(stream.gcount()));
#endif
    return data;
}
} // namespace

bool FileChunker::write_chunk(uint64_t file_id, int chunk_index, std::string_view binary_data,
                              bool allow_create) {
    return write_region(temp_file_path_ / (std::to_string(file_id) + ".dat"), chunk_index, binary_data,
                        allow_create);
}

std::string FileChunker::read_entire_file(uint64_t file_id) const {
    auto file_path = temp_file_path_ / (std::to_string(file_id) + ".dat");

    // Lê em bloco único. A versão anterior usava istreambuf_iterator, que
    // passa caractere a caractere pelo streambuf e custa ~20x mais CPU
    // (medido em Release: 4 MiB em 11,5 ms vs 0,57 ms com read()).
    std::ifstream ifs(file_path, std::ios::binary | std::ios::ate);
    if (!ifs.is_open() || !ifs.good()) {
        throw std::runtime_error("NOT_FOUND_ON_DISK");
    }

    const std::streampos end = ifs.tellg();
    if (end < 0) {
        throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    }

    std::string content(static_cast<size_t>(end), '\0');
    ifs.seekg(0, std::ios::beg);
    if (!content.empty() && !ifs.read(content.data(), static_cast<std::streamsize>(content.size()))) {
        throw std::runtime_error("IO_RESOURCE_EXHAUSTED");
    }

    return content;
}

size_t FileChunker::get_file_size(uint64_t file_id) const {
    auto file_path = temp_file_path_ / (std::to_string(file_id) + ".dat");
    std::error_code ec;
    const auto size = std::filesystem::file_size(file_path, ec);
    if (ec == std::errc::no_such_file_or_directory) {
        throw std::runtime_error("NOT_FOUND_ON_DISK");
    }
    if (ec) {
        throw std::filesystem::filesystem_error("get_file_size", file_path, ec);
    }
    return static_cast<size_t>(size);
}

std::string FileChunker::read_file_portion(uint64_t file_id, size_t offset, size_t length) const {
    return read_region(temp_file_path_ / (std::to_string(file_id)+".dat"),offset,length);
}

void FileChunker::delete_file(uint64_t file_id) const {
    auto file_path = temp_file_path_ / (std::to_string(file_id) + ".dat");
    std::error_code ec;
    if (std::filesystem::exists(file_path, ec)) {
        std::filesystem::remove(file_path, ec);
    }
}

std::vector<std::string> FileChunker::snapshot_canonical_files() const {
    std::vector<std::string> candidates;
    std::error_code ec;
    if (!std::filesystem::exists(temp_file_path_, ec)) {
        return candidates;
    }

    for (const auto& entry : std::filesystem::directory_iterator(temp_file_path_, ec)) {
        if (ec || !entry.is_regular_file()) {
            continue;
        }

        const auto filename = entry.path().filename().string();
        if (parse_canonical_file_id(filename)) candidates.push_back(filename);
    }
    return candidates;
}

void FileChunker::delete_orphaned_files(
    const std::vector<std::string>& candidates,
    const std::unordered_set<uint64_t>& valid_file_ids) const {
    for (const auto& filename : candidates) {
        const auto file_id = parse_canonical_file_id(filename);
        if (!file_id || std::filesystem::path(filename).filename().string() != filename) continue;
        if (valid_file_ids.find(*file_id) != valid_file_ids.end()) continue;

        std::error_code remove_error;
        std::filesystem::remove(temp_file_path_ / filename, remove_error);
    }
}

std::filesystem::path FileChunker::move_path() const {
    return temp_file_path_ / "storage-moves";
}

std::optional<uint64_t> FileChunker::try_file_size(const std::filesystem::path& path) const {
    std::error_code error;
    if (std::filesystem::is_directory(path, error)) {
        throw std::runtime_error("STORAGE_MOVE_FILESYSTEM_ERROR");
    }
    const auto size = std::filesystem::file_size(path, error);
    if (!error) return static_cast<uint64_t>(size);
    if (error == std::errc::no_such_file_or_directory) return std::nullopt;
    throw std::runtime_error("STORAGE_MOVE_FILESYSTEM_ERROR");
}

bool FileChunker::write_move_chunk(uint64_t move_item_id, int chunk_index, std::string_view binary_data,
                                   bool allow_create) {
    std::filesystem::create_directories(move_path());
    return write_region(move_path() / ("item-" + std::to_string(move_item_id) + ".part"), chunk_index,
                        binary_data, allow_create);
}

bool FileChunker::matches_move_chunk(uint64_t item_id, int chunk_index, std::string_view data) const {
    if (chunk_index < 0 || !validate_chunk_size(data.size())) return false;
    return read_region(move_path() / ("item-" + std::to_string(item_id) + ".part"),
                       static_cast<size_t>(chunk_index) * MAX_CHUNK_SIZE, data.size()) == data;
}

std::optional<uint64_t> FileChunker::try_get_move_file_size(uint64_t move_item_id) const {
    return try_file_size(move_path() / ("item-" + std::to_string(move_item_id) + ".part"));
}

size_t FileChunker::get_move_file_size(uint64_t move_item_id) const {
    const auto size = try_get_move_file_size(move_item_id);
    if (!size) throw std::runtime_error("MOVE_STAGING_NOT_FOUND");
    return *size;
}

void FileChunker::delete_move_file(uint64_t move_item_id) const {
    std::error_code error;
    std::filesystem::remove(move_path() / ("item-" + std::to_string(move_item_id) + ".part"), error);
}

void FileChunker::promote_move_file(uint64_t move_item_id, uint64_t file_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = move_path() / ("item-" + std::to_string(move_item_id) + ".part");
    const auto target = temp_file_path_ / (std::to_string(file_id) + ".dat");
    if (!try_file_size(source)) throw std::runtime_error("MOVE_STAGING_NOT_FOUND");
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("MOVE_STAGING_PROMOTION_FAILED");
}

void FileChunker::promote_move_proxy(uint64_t move_item_id, uint64_t file_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = move_path() / ("item-" + std::to_string(move_item_id) + ".part");
    const auto target = temp_file_path_ / (std::to_string(file_id) + ".proxy.dat");
    if (!try_file_size(source)) throw std::runtime_error("MOVE_STAGING_NOT_FOUND");
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("MOVE_STAGING_PROMOTION_FAILED");
}

void FileChunker::demote_move_file(uint64_t move_item_id, uint64_t file_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = temp_file_path_ / (std::to_string(file_id) + ".dat");
    const auto target = move_path() / ("item-" + std::to_string(move_item_id) + ".part");
    std::error_code error;
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    if (!try_file_size(source)) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
}

void FileChunker::demote_move_proxy(uint64_t move_item_id, uint64_t file_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = temp_file_path_ / (std::to_string(file_id) + ".proxy.dat");
    const auto target = move_path() / ("item-" + std::to_string(move_item_id) + ".part");
    std::error_code error;
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    if (!try_file_size(source)) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
}

std::optional<uint64_t> FileChunker::try_get_file_size(uint64_t file_id) const {
    return try_file_size(temp_file_path_ / (std::to_string(file_id) + ".dat"));
}

std::optional<uint64_t> FileChunker::try_get_proxy_file_size(uint64_t file_id) const {
    return try_file_size(temp_file_path_ / (std::to_string(file_id) + ".proxy.dat"));
}

void FileChunker::delete_uncommitted_move_target(uint64_t file_id, bool proxy) const {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    std::error_code error;
    std::filesystem::remove(temp_file_path_ / (std::to_string(file_id) + (proxy ? ".proxy.dat" : ".dat")), error);
    if (error) throw std::runtime_error("STORAGE_MOVE_FILESYSTEM_ERROR");
}

std::string FileChunker::read_proxy_file_portion(uint64_t file_id, size_t offset, size_t length) const {
    return read_region(temp_file_path_ / (std::to_string(file_id)+".proxy.dat"),offset,length);
}

void FileChunker::quarantine_file(uint64_t file_id, uint64_t move_job_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = temp_file_path_ / (std::to_string(file_id) + ".dat");
    const auto target = move_path() / ("cleanup-" + std::to_string(move_job_id) + ".dat");
    if (!try_file_size(source)) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    std::error_code create_error;
    std::filesystem::create_directories(move_path(), create_error);
    if (create_error) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
}

std::optional<uint64_t> FileChunker::try_get_quarantined_file_size(uint64_t move_job_id) const {
    return try_file_size(move_path() / ("cleanup-" + std::to_string(move_job_id) + ".dat"));
}

void FileChunker::quarantine_proxy(uint64_t file_id, uint64_t move_job_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = temp_file_path_ / (std::to_string(file_id) + ".proxy.dat");
    const auto target = move_path() / ("cleanup-" + std::to_string(move_job_id) + ".proxy.dat");
    if (!try_file_size(source)) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
    if (try_file_size(target)) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    std::error_code create_error;
    std::filesystem::create_directories(move_path(), create_error);
    if (create_error) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("SOURCE_QUARANTINE_FAILED");
}

std::optional<uint64_t> FileChunker::try_get_quarantined_proxy_size(uint64_t move_job_id) const {
    return try_file_size(move_path() / ("cleanup-" + std::to_string(move_job_id) + ".proxy.dat"));
}

void FileChunker::restore_quarantined_file(uint64_t file_id, uint64_t move_job_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = move_path() / ("cleanup-" + std::to_string(move_job_id) + ".dat");
    const auto target = temp_file_path_ / (std::to_string(file_id) + ".dat");
    const auto source_size = try_file_size(source);
    const auto target_size = try_file_size(target);
    if (source_size && target_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    if (target_size && !source_size) return;
    if (!source_size && !target_size) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
}

void FileChunker::restore_quarantined_proxy(uint64_t file_id, uint64_t move_job_id) {
    std::lock_guard<std::mutex> lock(m_locks[file_id % NUM_STRIPES]);
    const auto source = move_path() / ("cleanup-" + std::to_string(move_job_id) + ".proxy.dat");
    const auto target = temp_file_path_ / (std::to_string(file_id) + ".proxy.dat");
    const auto source_size = try_file_size(source);
    const auto target_size = try_file_size(target);
    if (source_size && target_size) throw std::runtime_error("STORAGE_MOVE_TARGET_CONFLICT");
    if (target_size && !source_size) return;
    if (!source_size && !target_size) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
    std::error_code error;
    std::filesystem::rename(source, target, error);
    if (error) throw std::runtime_error("STORAGE_MOVE_ROLLBACK_FAILED");
}

void FileChunker::delete_quarantined_file(uint64_t move_job_id) const {
    std::error_code error;
    std::filesystem::remove(move_path() / ("cleanup-" + std::to_string(move_job_id) + ".dat"), error);
    if (error) throw std::runtime_error("SOURCE_CLEANUP_FAILED");
    error.clear();
    std::filesystem::remove(move_path() / ("cleanup-" + std::to_string(move_job_id) + ".proxy.dat"), error);
    if (error) throw std::runtime_error("SOURCE_CLEANUP_FAILED");
}

std::vector<std::string> FileChunker::snapshot_move_artifacts() const {
    std::vector<std::string> candidates;
    std::error_code error;
    if (!std::filesystem::exists(move_path(), error)) return candidates;
    for (const auto& entry : std::filesystem::directory_iterator(move_path(), error)) {
        if (error || !entry.is_regular_file()) continue;
        const auto name = entry.path().filename().string();
        if (parse_move_artifact_id(name)) candidates.push_back(name);
    }
    return candidates;
}

void FileChunker::delete_orphaned_move_files(const std::vector<std::string>& candidates,
                                             const std::unordered_set<uint64_t>& valid_item_ids,
                                             const std::unordered_set<uint64_t>& protected_cleanup_job_ids) const {
    for (const auto& name : candidates) {
        if (std::filesystem::path(name).filename().string() != name) continue;
        const auto id = parse_move_artifact_id(name);
        if (!id) continue;
        const bool is_cleanup = name.rfind("cleanup-", 0) == 0;
        const bool protected_artifact = is_cleanup
            ? protected_cleanup_job_ids.count(*id) > 0
            : valid_item_ids.count(*id) > 0;
        if (!protected_artifact) {
            std::error_code remove_error;
            std::filesystem::remove(move_path() / name, remove_error);
        }
    }
}
