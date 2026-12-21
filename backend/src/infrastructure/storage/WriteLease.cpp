#include "infrastructure/storage/FileChunker.hpp"
#include <cerrno>
#include <chrono>
#include <stdexcept>
#include <thread>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

FileChunker::WriteLease FileChunker::lock_write(uint64_t id, std::optional<int> index, bool move) const {
    return WriteLease(temp_file_path_, id, index, move);
}

FileChunker::WriteLease::WriteLease(const std::filesystem::path& root, uint64_t id, std::optional<int> index,
                                    bool move) {
    using namespace std::chrono_literals;
    if (index && *index < 0) throw std::runtime_error("INVALID_CHUNK_INDEX");
    // Lock bytes beyond EOF of a single stable, empty inode. Never unlink it
    // while serving requests. Aliases for very large IDs only serialize work.
    constexpr uint64_t width = uint64_t{1} << 31;
    const uint64_t slot = (id & 0x3fffffffULL) + (move ? 0x40000000ULL : 0);
    [[maybe_unused]] const uint64_t start = slot * width + index.value_or(0);
    [[maybe_unused]] const uint64_t length = index ? 1 : width;
    const auto path = root / ".nanika-writers";
    const auto deadline = std::chrono::steady_clock::now() + 5s;
#ifdef _WIN32
    const auto fd = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                nullptr, OPEN_ALWAYS, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (fd == INVALID_HANDLE_VALUE) throw std::runtime_error("CHUNK_WRITE_FAILED");
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(fd, &info) || info.nNumberOfLinks != 1 ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) {
        CloseHandle(fd);
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    }
    OVERLAPPED range{};
    range.Offset = static_cast<DWORD>(start);
    range.OffsetHigh = static_cast<DWORD>(start >> 32);
    while (!LockFileEx(fd, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, static_cast<DWORD>(length), 0,
                       &range)) {
        const bool busy = GetLastError() == ERROR_LOCK_VIOLATION;
        if (!busy || std::chrono::steady_clock::now() >= deadline) {
            CloseHandle(fd);
            throw std::runtime_error(busy ? "CHUNK_LOCK_TIMEOUT" : "CHUNK_WRITE_FAILED");
        }
        std::this_thread::sleep_for(5ms);
    }
    handle_ = reinterpret_cast<std::intptr_t>(fd);
#else
    const int fd = ::open(path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
    if (fd < 0) {
        if (errno == ENOSPC || errno == EDQUOT) throw std::runtime_error("STORAGE_FULL");
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    }
    struct stat info {};
    if (::fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_nlink != 1) {
        ::close(fd);
        throw std::runtime_error("CHUNK_WRITE_FAILED");
    }
#ifdef F_OFD_SETLK
    // Open-file-description locks conflict even in the same process. Classic
    // POSIX process locks could be lost on close of an unrelated descriptor.
    static_assert(sizeof(off_t) >= 8);
    struct flock range {};
    range.l_type = F_WRLCK;
    range.l_whence = SEEK_SET;
    range.l_start = static_cast<off_t>(start);
    range.l_len = static_cast<off_t>(length);
    const auto acquire = [&] { return ::fcntl(fd, F_OFD_SETLK, &range); };
#else
    // Coarser fallback on systems with flock but no OFD byte-range locks.
    const auto acquire = [&] { return ::flock(fd, LOCK_EX | LOCK_NB); };
#endif
    while (acquire() != 0) {
        const int code = errno;
        const bool busy = code == EAGAIN || code == EWOULDBLOCK || code == EACCES || code == EINTR;
        if (!busy || std::chrono::steady_clock::now() >= deadline) {
            ::close(fd);
            throw std::runtime_error(busy ? "CHUNK_LOCK_TIMEOUT" : "CHUNK_WRITE_FAILED");
        }
        std::this_thread::sleep_for(5ms);
    }
    handle_ = fd;
#endif
}

FileChunker::WriteLease::~WriteLease() noexcept {
#ifdef _WIN32
    CloseHandle(reinterpret_cast<HANDLE>(handle_));
#else
    ::close(static_cast<int>(handle_));
#endif
}
