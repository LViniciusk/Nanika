#pragma once

#include <sodium.h>
#include <string>

namespace AuthDetail {
class ScopedMemoryWipe final {
public:
    ScopedMemoryWipe(void* data, size_t size) noexcept : data_(data), size_(size) {}
    explicit ScopedMemoryWipe(std::string& value) noexcept
        : ScopedMemoryWipe(value.data(), value.size()) {}
    ~ScopedMemoryWipe() noexcept {
        sodium_memzero(data_, size_);
    }
    ScopedMemoryWipe(const ScopedMemoryWipe&) = delete;
    ScopedMemoryWipe& operator=(const ScopedMemoryWipe&) = delete;

private:
    void* data_;
    size_t size_;
};
}
